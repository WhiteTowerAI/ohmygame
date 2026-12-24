// The icon of a tool item without a step, chosen from its title.
import { Bolt, FileText, Pencil, Search, Terminal, WandSparkles, type IconComponent } from "../icons.ts";

/**
 * For chats from before steps: an icon from the verb the engine's title starts with, or, in chats moved over from
 * beta.5, the agent's tool name (`bash`, `Read`, `apply_patch`, `server/gen_image`, `opencode_native_tools__read`).
 */
export function titleIcon(title: string): IconComponent {
  const verb = title.split(" ", 1)[0]!.toLowerCase().replace(/:$/, "").split(/__|\//).at(-1)!;
  if (/^(ran|bash|shell|powershell|terminal|command|(exec|run)_?command|local_shell)$/.test(verb)) return Terminal;
  if (/^(read|listed|ls|list|list_dir|view|read_file|cat)$/.test(verb)) return FileText;
  if (/^(edited|wrote|created|edit|multiedit|write|write_file|create|apply_patch|patch|str_replace|notebookedit)$/.test(verb)) return Pencil;
  if (/^(searched|found|grep|glob|find|search|websearch|web_search)$/.test(verb)) return Search;
  if (/^(generat|spend|gen_)/.test(verb)) return WandSparkles;
  return Bolt;
}
