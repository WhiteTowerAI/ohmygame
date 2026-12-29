// Exporting a chat transcript as Markdown or structured JSON for post-mortem review and sharing (`omg chat export`).
// Redacts secrets centrally via `core/redact.ts`, reuses `describe.ts` aggregations, and omits internal session IDs.
import path from "node:path";
import type { ChatErrorDiagnostics, ChatItem, ChatPermissionMode, ChatStep, ChatSummary, ChatUsage } from "@omg/protocol";
import { redactSecrets } from "../core/redact.ts";
import { sanitizeExportName } from "../project/archive.ts";
import { chatUsage, describeUsage, foldedItems, formatTokens, localTime, oneLine, speakers } from "./describe.ts";

export type ChatExportFormat = "markdown" | "json";
export type ChatExportScope = "all" | "messages" | "user" | "agent";

export interface ChatExportModel {
  id: string;
  provider?: string;
}

export interface ChatExportSummary {
  turns: number;
  foldedTurns: number;
  toolCalls: number;
  failedToolCalls: number;
  failedTools: { name: string; count: number }[];
  errors: number;
  limits: number;
  stops: number;
  agents: { id: string; title: string }[];
  models: ChatExportModel[];
  usage?: ChatUsage & { turns: number };
  latestContext?: { used: number; window: number };
}

export interface ChatExportPayload {
  version: 1;
  exportedAt: string;
  scope: ChatExportScope;
  project: { name: string };
  chat: {
    id: string;
    title: string;
    agent: string;
    agentTitle: string;
    model?: string;
    provider?: string;
    effort?: string;
    speed?: string;
    permission: ChatPermissionMode;
    status: ChatSummary["status"];
    createdAt: string;
    updatedAt: string;
    archivedAt?: string;
  };
  summary: ChatExportSummary;
  folded: string[];
  items: ChatItem[];
}

export interface ChatExportResult {
  format: ChatExportFormat;
  scope: ChatExportScope;
  filename: string;
  mimeType: string;
  content: string;
  bytes: number;
  summary: ChatExportSummary;
}

export interface ChatExportInput {
  chat: ChatSummary;
  items: readonly ChatItem[];
  projectName: string;
  permission: ChatPermissionMode;
  titleOf: (agent: string) => string;
  format: ChatExportFormat;
  scope?: ChatExportScope;
  includeFolded?: boolean;
  exportedAt?: string;
}

function matchesExportScope(item: ChatItem, scope: ChatExportScope): boolean {
  if (scope === "all") return true;
  if (scope === "user") return item.kind === "user";
  if (scope === "agent") return (item.kind === "agent" && Boolean(item.text.trim())) || item.kind === "plan";
  return item.kind === "user" || (item.kind === "agent" && Boolean(item.text.trim())) || item.kind === "plan" || item.kind === "switched";
}

/** Extracts an explicit provider prefix from a qualified model ID (`provider/model`), or undefined when unqualified. */
export function providerOfModel(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const slash = model.indexOf("/");
  return slash > 0 ? model.slice(0, slash) : undefined;
}

function redactStep(step: ChatStep | undefined): ChatStep | undefined {
  if (!step) return undefined;
  const helper = step.helper?.delegate
    ? {
        ...step.helper,
        delegate: {
          ...step.helper.delegate,
          // Never export raw local machine paths; keep the human-readable project label instead.
          project: step.helper.delegate.projectName || path.basename(step.helper.delegate.project),
        },
      }
    : step.helper;
  return {
    ...step,
    ...(step.target !== undefined ? { target: redactSecrets(step.target) } : {}),
    ...(helper !== undefined ? { helper } : {}),
  };
}

function redactDiagnostics(diagnostics: ChatErrorDiagnostics | undefined): ChatErrorDiagnostics | undefined {
  if (!diagnostics) return undefined;
  return {
    ...diagnostics,
    ...(diagnostics.detail !== undefined ? { detail: redactSecrets(diagnostics.detail) } : {}),
    ...(diagnostics.proxy !== undefined ? { proxy: redactSecrets(diagnostics.proxy) } : {}),
  };
}

/** Deep-redacts secrets from a chat item while stripping ephemeral live helper progress. */
export function redactChatItem(item: ChatItem): ChatItem {
  switch (item.kind) {
    case "user":
      return {
        ...item,
        text: redactSecrets(item.text),
        ...(item.elements ? { elements: item.elements.map((entry) => redactSecrets(entry)) } : {}),
      };
    case "agent":
      return { ...item, text: redactSecrets(item.text) };
    case "tool": {
      const { helperProgress: _ephemeral, ...durable } = item;
      return {
        ...durable,
        title: redactSecrets(item.title),
        ...(item.detail !== undefined ? { detail: redactSecrets(item.detail) } : {}),
        ...(item.step ? { step: redactStep(item.step) } : {}),
      };
    }
    case "confirm":
      return {
        ...item,
        title: redactSecrets(item.title),
        ...(item.detail !== undefined ? { detail: redactSecrets(item.detail) } : {}),
        ...(item.step ? { step: redactStep(item.step) } : {}),
      };
    case "questions":
      return {
        ...item,
        questions: item.questions.map((question) => ({
          ...question,
          question: redactSecrets(question.question),
          ...(question.header !== undefined ? { header: redactSecrets(question.header) } : {}),
          options: question.options.map((option) => ({
            label: redactSecrets(option.label),
            ...(option.description !== undefined ? { description: redactSecrets(option.description) } : {}),
          })),
        })),
        ...(item.answers
          ? {
              answers: Object.fromEntries(
                Object.entries(item.answers).map(([key, values]) => [key, values.map((value) => redactSecrets(value))]),
              ),
            }
          : {}),
      };
    case "plan":
      return { ...item, text: redactSecrets(item.text) };
    case "todos":
      return {
        ...item,
        todos: item.todos.map((todo) => ({ ...todo, text: redactSecrets(todo.text) })),
      };
    case "skill":
      return { ...item, description: redactSecrets(item.description) };
    case "note":
      return {
        ...item,
        text: redactSecrets(item.text),
        ...(item.diagnostics ? { diagnostics: redactDiagnostics(item.diagnostics) } : {}),
      };
    case "changes":
    case "usage":
    case "rewound":
    case "switched":
      return item;
  }
}

function failedToolLabel(item: ChatItem & { kind: "tool" }): string {
  const step = item.step;
  if (step?.action === "mcp" && step.name) return step.server ? `${step.server}/${step.name}` : step.name;
  if (step?.target) return `${step.action}: ${oneLine(step.target, 80)}`;
  return oneLine(item.title, 80);
}

function summarizeExport(
  chat: ChatSummary,
  items: readonly ChatItem[],
  folded: ReadonlySet<string>,
  titleOf: (agent: string) => string,
): ChatExportSummary {
  const activeItems = items.filter((item) => !folded.has(item.id));
  const turns = activeItems.filter((item) => item.kind === "user" && !item.steered).length;
  const foldedTurns = items.filter((item) => folded.has(item.id) && item.kind === "user" && !item.steered).length;
  const failedCounts = new Map<string, number>();
  let toolCalls = 0;
  let failedToolCalls = 0;
  let errors = 0;
  let limits = 0;
  let stops = 0;
  let latestContext: { used: number; window: number } | undefined;

  const agentIds = new Set<string>();
  const modelIds = new Set<string>();
  const seenSpeakers = speakers(items, chat.agent);
  for (const item of items) {
    if (item.kind === "switched") {
      agentIds.add(item.from);
      agentIds.add(item.agent);
    } else if (item.kind === "usage") {
      if (item.agent) agentIds.add(item.agent);
      if (item.model) modelIds.add(item.model);
    } else if (item.kind === "agent" || item.kind === "tool") {
      agentIds.add(seenSpeakers(item.id));
    }
  }
  agentIds.add(chat.agent);
  if (chat.model) modelIds.add(chat.model);

  for (const item of activeItems) {
    if (item.kind === "tool") {
      toolCalls++;
      if (item.status === "failed") {
        failedToolCalls++;
        const label = failedToolLabel(item);
        failedCounts.set(label, (failedCounts.get(label) ?? 0) + 1);
      }
    } else if (item.kind === "note") {
      if (item.about === "error" || item.about === "signedOut") errors++;
      else if (item.about === "limit") limits++;
      else if (item.about === "stopped") stops++;
    } else if (item.kind === "usage" && item.usage.context) {
      latestContext = { ...item.usage.context };
    }
  }

  const failedTools = [...failedCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([name, count]) => ({ name, count }));

  const usage = chatUsage(activeItems);
  const agents = [...agentIds].map((id) => ({ id, title: titleOf(id) }));
  const models: ChatExportModel[] = [...modelIds].map((id) => {
    const provider = providerOfModel(id);
    return provider ? { id, provider } : { id };
  });

  return {
    turns,
    foldedTurns,
    toolCalls,
    failedToolCalls,
    failedTools,
    errors,
    limits,
    stops,
    agents,
    models,
    ...(usage ? { usage } : {}),
    ...(latestContext ? { latestContext } : {}),
  };
}

/** Builds the redacted, versioned structured export payload for a chat. */
export function buildChatExportPayload(
  input: Omit<ChatExportInput, "format" | "includeFolded">,
): { payload: ChatExportPayload; speakerOf: (id: string) => string } {
  const exportedAt = input.exportedAt ?? new Date().toISOString();
  const scope: ChatExportScope = input.scope ?? "all";
  const redactedItems = input.items.map(redactChatItem);
  const folded = foldedItems(redactedItems);
  const speakerOf = speakers(redactedItems, input.chat.agent);
  const summary = summarizeExport(input.chat, redactedItems, folded, input.titleOf);
  const filteredItems = scope === "all" ? redactedItems : redactedItems.filter((item) => matchesExportScope(item, scope));
  const includedIds = new Set(filteredItems.map((item) => item.id));
  const provider = providerOfModel(input.chat.model);
  return {
    speakerOf,
    payload: {
      version: 1,
      exportedAt,
      scope,
      project: { name: input.projectName },
      chat: {
        id: input.chat.id,
        title: redactSecrets(input.chat.title),
        agent: input.chat.agent,
        agentTitle: input.titleOf(input.chat.agent),
        ...(input.chat.model ? { model: input.chat.model } : {}),
        ...(provider ? { provider } : {}),
        ...(input.chat.effort ? { effort: input.chat.effort } : {}),
        ...(input.chat.speed ? { speed: input.chat.speed } : {}),
        permission: input.permission,
        status: input.chat.status,
        createdAt: input.chat.createdAt,
        updatedAt: input.chat.updatedAt,
        ...(input.chat.archivedAt ? { archivedAt: input.chat.archivedAt } : {}),
      },
      summary,
      folded: [...folded].filter((id) => includedIds.has(id)),
      items: filteredItems,
    },
  };
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function codeBlock(text: string, lang = ""): string {
  const matches = text.match(/`{3,}/g);
  const longest = matches ? Math.max(...matches.map((run) => run.length)) : 2;
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${lang}\n${text.replace(/\n+$/, "")}\n${fence}`;
}

function localClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const two = (value: number) => String(value).padStart(2, "0");
  return `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

function formatIsoTime(iso: string): string {
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? iso : localTime(iso);
}

function renderToolMarkdown(item: ChatItem & { kind: "tool" }): string {
  const clock = localClock(item.at);
  const unconfirmedHelper =
    item.status === "done" &&
    item.step?.action === "helper" &&
    (item.step.helper?.mode === "launch" || item.step.name === "start" || item.step.helper?.outcome === "unknown");
  const mark = item.status === "failed" ? "✗" : item.status === "running" ? "…" : unconfirmedHelper ? "•" : "✓";
  const prefix = clock ? `[${clock}] ` : "";
  const metaParts: string[] = [];
  if (item.step?.action === "helper" && item.step.helper) {
    if (item.step.helper.role) metaParts.push(item.step.helper.role);
    if (item.step.helper.steps) metaParts.push(`${item.step.helper.steps} ${item.step.helper.steps === 1 ? "step" : "steps"}`);
    if (item.step.helper.outcome && item.step.helper.outcome !== "completed") metaParts.push(item.step.helper.outcome);
  }
  if (item.generation?.entry) metaParts.push(`gen: ${item.generation.entry}`);
  if (item.generation?.error?.code) metaParts.push(`error: ${item.generation.error.code}`);
  if (item.files?.length) metaParts.push(`files: ${item.files.join(", ")}`);
  const metaSuffix = metaParts.length ? ` _(${metaParts.join(" · ")})_` : "";
  const detail = item.detail?.trim();

  if (item.status === "failed") {
    const lines = [`- ${prefix}${mark} **${item.title}**${metaSuffix}`];
    if (item.generation?.error?.provider) {
      const p = item.generation.error.provider;
      const parts = [p.model && `model=${p.model}`, p.httpStatus && `status=${p.httpStatus}`, p.code && `code=${p.code}`, p.requestId && `requestId=${p.requestId}`].filter(Boolean);
      if (parts.length) lines.push(`  - Provider error: \`${parts.join(" ")}\``);
    }
    if (detail) {
      lines.push("");
      lines.push(codeBlock(detail));
    }
    return lines.join("\n");
  }

  if (detail) {
    const summary = `${prefix}${mark} <strong>${escapeHtml(item.title)}</strong>${metaParts.length ? ` (${escapeHtml(metaParts.join(" · "))})` : ""}`;
    return `<details>\n<summary>${summary}</summary>\n\n${codeBlock(detail)}\n\n</details>`;
  }

  return `- ${prefix}${mark} **${item.title}**${metaSuffix}`;
}

function userAttachmentBullets(item: ChatItem & { kind: "user" }): string[] {
  const meta: string[] = [];
  if (item.images?.length) meta.push(`- Images: ${item.images.map((file) => `\`${file}\``).join(", ")}`);
  if (item.files?.length) meta.push(`- Files: ${item.files.map((file) => `\`${file}\``).join(", ")}`);
  if (item.folders?.length) meta.push(`- Folders: ${item.folders.map((folder) => `\`${folder}\``).join(", ")}`);
  if (item.document) meta.push(`- Document: ${item.document}`);
  if (item.canvas) meta.push(`- Canvas board: ${item.canvas.name}${item.canvas.selected ? ` (${item.canvas.selected} selected)` : ""}`);
  if (item.elements?.length) meta.push(`- Picked elements: ${item.elements.map((el) => `\`${el}\``).join(", ")}`);
  return meta;
}

function userTags(item: ChatItem & { kind: "user" }): string[] {
  const tags: string[] = [];
  if (item.plan) tags.push("plan mode");
  if (item.skill) tags.push(item.style ? "save style as Skill" : "save as Skill");
  if (item.steered) tags.push("steered");
  return tags;
}

function renderItemMarkdown(item: ChatItem, speaker: string, titleOf: (agent: string) => string): string | undefined {
  switch (item.kind) {
    case "user": {
      const tags = userTags(item);
      const meta = userAttachmentBullets(item);
      const heading = item.steered ? `#### Steered message · ${formatIsoTime(item.at)}` : `### User${tags.length ? ` (${tags.join(", ")})` : ""}`;
      return [heading, "", item.text, ...(meta.length ? ["", ...meta] : [])].join("\n");
    }
    case "agent": {
      const text = item.text.trim();
      if (!text) return undefined;
      return `### Assistant (${speaker})\n\n${text}`;
    }
    case "tool":
      return renderToolMarkdown(item);
    case "confirm": {
      const answer = item.answer ?? "waiting";
      const lines = [`- **Approval** (${answer}): ${item.title}`];
      if (item.detail?.trim()) {
        lines.push("");
        lines.push(codeBlock(item.detail.trim()));
      }
      return lines.join("\n");
    }
    case "questions": {
      const lines = ["#### Questions"];
      for (const question of item.questions) {
        const picked = item.skipped ? "_skipped_" : item.answers ? (item.answers[question.id] ?? []).join(", ") || "_no answer_" : "_waiting_";
        lines.push(`- **${question.question}**: ${picked}${item.auto ? " _(auto-selected)_" : ""}`);
      }
      return lines.join("\n");
    }
    case "plan":
      return [`#### Proposed plan (${speaker})`, "", item.text.trim()].join("\n");
    case "todos": {
      if (!item.todos.length) return "- **To-do list**: cleared";
      const done = item.todos.filter((todo) => todo.status === "done").length;
      const lines = [`#### To-do (${done}/${item.todos.length} done)`];
      for (const todo of item.todos) {
        const box = todo.status === "done" ? "x" : todo.status === "running" ? "~" : " ";
        lines.push(`- [${box}] ${todo.text}`);
      }
      return lines.join("\n");
    }
    case "skill":
      return `- **Skill ${item.updated ? "updated" : "saved"}**: \`${item.name}\` — ${item.description}`;
    case "changes": {
      const diffStats = item.added !== undefined || item.removed !== undefined ? ` (+${item.added ?? 0} / -${item.removed ?? 0})` : "";
      const state = item.undone ? " _(undone)_" : "";
      const lines = [`#### File changes (${item.count} ${item.count === 1 ? "file" : "files"}${diffStats})${state}`];
      for (const file of item.files) {
        const label = file.change === "renamed" && file.from ? `\`${file.from}\` → \`${file.path}\`` : `\`${file.path}\``;
        const badge = file.change === "added" ? "+" : file.change === "removed" ? "-" : file.change === "renamed" ? "→" : "~";
        const delta = file.added !== undefined || file.removed !== undefined ? ` (+${file.added ?? 0}/-${file.removed ?? 0})` : "";
        lines.push(`- ${badge} ${label}${delta}`);
      }
      return lines.join("\n");
    }
    case "note": {
      if (item.about === "retrying" && !item.text.trim()) return undefined;
      const label =
        item.about === "error"
          ? "Error"
          : item.about === "limit"
            ? "Usage limit"
            : item.about === "stopped"
              ? "Stopped"
              : item.about === "signedOut"
                ? "Signed out"
                : item.about === "retrying"
                  ? "Retrying"
                  : "Note";
      const lines = [`> **${label}** (${formatIsoTime(item.at)}): ${item.text}`];
      if (item.resets) lines.push(`> Resets at: ${formatIsoTime(item.resets)}`);
      if (item.diagnostics) {
        const d = item.diagnostics;
        const fields = [
          d.provider && `provider=\`${d.provider}\``,
          d.model && `model=\`${d.model}\``,
          d.status !== undefined && `status=\`${d.status}\``,
          d.code && `code=\`${d.code}\``,
          d.retries !== undefined && `retries=\`${d.retries}\``,
          d.requestId && `requestId=\`${d.requestId}\``,
          d.proxy && `proxy=\`${d.proxy}\``,
        ].filter(Boolean);
        if (fields.length) lines.push(`> Diagnostics: ${fields.join(" · ")}`);
        if (d.detail) lines.push(`> Detail: ${oneLine(d.detail, 400)}`);
      }
      return lines.join("\n");
    }
    case "usage": {
      const who = [item.agent ? titleOf(item.agent) : speaker, item.model ? `\`${item.model}\`` : undefined].filter(Boolean).join(" · ");
      return `_Usage (${who}): ${describeUsage(item.usage)}_`;
    }
    case "switched":
      return `> **Switched agent** (${formatIsoTime(item.at)}): ${titleOf(item.from)} → ${titleOf(item.agent)}`;
    case "rewound":
      return `> **Rewound** (${formatIsoTime(item.at)}): returned to before message \`#${item.from}\` and ${item.edited ? "edited" : "retried"} it`;
  }
}

const SCOPE_LABELS: Record<ChatExportScope, string> = {
  all: "Everything (tools & usage)",
  messages: "Conversation (user & agent)",
  user: "User messages only",
  agent: "Agent replies only",
};

/** Renders a redacted `ChatExportPayload` into review-ready Markdown. */
export function renderChatMarkdown(
  payload: ChatExportPayload,
  titleOf: (agent: string) => string,
  includeFolded = false,
  speakerOf: (id: string) => string = speakers(payload.items, payload.chat.agent),
): string {
  const { chat, summary, items, scope } = payload;
  const folded = new Set(payload.folded);
  const title = chat.title || `Chat ${chat.id}`;
  const visibleItems = includeFolded ? items : items.filter((item) => !folded.has(item.id));

  const metaLines: string[] = [
    `- **Project**: ${payload.project.name}`,
    `- **Chat ID**: \`${chat.id}\``,
    `- **Exported**: ${formatIsoTime(payload.exportedAt)}`,
    ...(scope !== "all" ? [`- **Scope**: ${SCOPE_LABELS[scope]}`] : []),
    `- **Time range**: ${formatIsoTime(chat.createdAt)} → ${formatIsoTime(chat.updatedAt)}`,
  ];

  const agentAndModelLines: string[] = [
    `- **Agents**: ${summary.agents.map((agent) => agent.title).join(", ")}`,
    ...(summary.models.length
      ? [
          `- **Models**: ${summary.models
            .map((model) => (model.provider ? `\`${model.id}\` (provider: \`${model.provider}\`)` : `\`${model.id}\``))
            .join(", ")}`,
        ]
      : []),
  ];

  if (scope === "all") {
    const summaryBits: string[] = [
      `${summary.turns} ${summary.turns === 1 ? "turn" : "turns"}`,
      ...(summary.foldedTurns ? [`${summary.foldedTurns} retried/edited`] : []),
      `${summary.toolCalls} tool ${summary.toolCalls === 1 ? "call" : "calls"}${summary.failedToolCalls ? ` (${summary.failedToolCalls} failed)` : ""}`,
      ...(summary.errors ? [`${summary.errors} ${summary.errors === 1 ? "error" : "errors"}`] : []),
      ...(summary.limits ? [`${summary.limits} usage ${summary.limits === 1 ? "limit" : "limits"}`] : []),
      ...(summary.stops ? [`${summary.stops} stopped`] : []),
    ];
    metaLines.push(
      `- **Permission mode**: \`${chat.permission}\``,
      ...agentAndModelLines,
      `- **Overview**: ${summaryBits.join(" · ")}`,
      ...(summary.usage ? [`- **Token usage**: ${describeUsage(summary.usage)} (${summary.usage.turns} ${summary.usage.turns === 1 ? "turn" : "turns"} reported)`] : []),
      ...(summary.latestContext
        ? [
            `- **Latest context**: ${Math.round((summary.latestContext.used / summary.latestContext.window) * 100)}% (${formatTokens(summary.latestContext.used)} / ${formatTokens(summary.latestContext.window)})`,
          ]
        : []),
      ...(summary.failedTools.length
        ? [`- **Failed tools**: ${summary.failedTools.map((entry) => `\`${entry.name}\`${entry.count > 1 ? ` ×${entry.count}` : ""}`).join(", ")}`]
        : []),
    );
  } else if (scope === "user") {
    metaLines.push(`- **Messages**: ${visibleItems.length}`);
  } else {
    metaLines.push(...agentAndModelLines);
  }

  const sections: string[] = [`# ${title}`, "", ...metaLines];

  if (scope === "user") {
    let index = 0;
    for (const item of visibleItems) {
      if (item.kind !== "user") continue;
      index++;
      const tags = [...userTags(item), ...(folded.has(item.id) ? ["earlier attempt"] : [])];
      const meta = userAttachmentBullets(item);
      sections.push("", "---", "", `## ${index} · ${formatIsoTime(item.at)}${tags.length ? ` (${tags.join(", ")})` : ""}`, "", item.text);
      if (meta.length) sections.push("", ...meta);
    }
    return `${sections.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
  }

  if (scope === "agent") {
    let index = 0;
    for (const item of visibleItems) {
      if (item.kind !== "agent" && item.kind !== "plan") continue;
      const body = item.text.trim();
      if (!body) continue;
      index++;
      const who = titleOf(speakerOf(item.id));
      const kindLabel = item.kind === "plan" ? `Proposed plan · ${who}` : who;
      const rewoundTag = folded.has(item.id) ? " (earlier attempt)" : "";
      sections.push("", "---", "", `## ${index} · ${kindLabel} · ${formatIsoTime(item.at)}${rewoundTag}`, "", body);
    }
    return `${sections.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
  }

  let turnNumber = 0;
  let foldedTurnNumber = 0;

  for (const item of visibleItems) {
    const isFolded = folded.has(item.id);
    if (item.kind === "user" && !item.steered) {
      if (isFolded) {
        foldedTurnNumber++;
        sections.push("", "---", "", `## Earlier attempt #${foldedTurnNumber} (rewound) · ${formatIsoTime(item.at)}`);
      } else {
        turnNumber++;
        sections.push("", "---", "", `## Turn ${turnNumber} · ${formatIsoTime(item.at)}`);
      }
    }

    const rendered = renderItemMarkdown(item, titleOf(speakerOf(item.id)), titleOf);
    if (rendered) sections.push("", rendered);
  }

  return `${sections.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}

/** Exports a chat transcript as redacted Markdown or structured JSON, with a portable default filename. */
export function exportChat(input: ChatExportInput): ChatExportResult {
  const { payload, speakerOf } = buildChatExportPayload(input);
  const content =
    input.format === "json"
      ? `${JSON.stringify(payload, null, 2)}\n`
      : renderChatMarkdown(payload, input.titleOf, Boolean(input.includeFolded), speakerOf);
  const extension = input.format === "json" ? "json" : "md";
  const mimeType = input.format === "json" ? "application/json; charset=utf-8" : "text/markdown; charset=utf-8";
  const datePart = payload.exportedAt.slice(0, 10);
  const stem = sanitizeExportName(payload.chat.title || `chat-${payload.chat.id}`).slice(0, 60).trim() || `chat-${payload.chat.id}`;
  const scopePart = payload.scope === "all" ? "" : `-${payload.scope}`;
  const filename = `${stem}${scopePart}-${datePart}.${extension}`;
  return {
    format: input.format,
    scope: payload.scope,
    filename,
    mimeType,
    content,
    bytes: Buffer.byteLength(content, "utf8"),
    summary: payload.summary,
  };
}
