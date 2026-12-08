import type { Turn } from "../shared/contracts.js";

/**
 * beta.5.15: a conversation as Markdown, to paste into the new OhMyGame (or any agent) and go on from it, since
 * chats don't move over. What was said, the plans proposed and which tools ran; not the files they changed.
 */
export function conversationMarkdown(title: string, turns: Turn[], names: { you: string; agent: string }): string {
  const parts = [`# ${title}`];
  for (const turn of turns) {
    for (const item of turn.items) {
      if (item.type === "userMessage" && item.text.trim()) parts.push(`## ${names.you}\n\n${item.text.trim()}`);
      else if (item.type === "agentMessage" && item.text.trim()) parts.push(`## ${names.agent}\n\n${item.text.trim()}`);
      else if (item.type === "proposedPlan" && item.markdown.trim()) parts.push(item.markdown.trim());
      else if (item.type === "dynamicToolCall" || item.type === "mcpToolCall") parts.push(`> ${item.tool}`);
    }
  }
  return `${parts.join("\n\n")}\n`;
}
