// Pure parser and localization helper for ACP startup handshake timeouts (`initialize`), shared by Settings › Agent
// (`AgentModels`) and chat error cards (`TurnError`) and kept free of DOM/React imports for direct unit testing.

export interface AcpInitTimeoutParsed {
  title: string;
  command?: string;
  updateCommand?: string;
  signInCommand?: string;
  output?: string;
}

export interface AcpInitTimeoutContext {
  title?: string;
  command?: string;
  updateCommand?: string;
  signInCommand?: string;
}

export interface AcpInitTimeoutDescribed {
  title: string;
  command: string;
  updateCommand?: string;
  signInCommand?: string;
  output?: string;
  /** Plain-text localized summary (used in chat error cards or plain text contexts). */
  summaryText: string;
}

const NEW_INIT_TIMEOUT =
  /^Local (.+?) CLI \(`([^`]+)`\) timed out waiting for ACP initialize[\s\S]*?(?: CLI output: ([\s\S]+))?$/;
const LEGACY_INIT_TIMEOUT = /^(?:.+? couldn't take the message: )?(.+?) didn't answer initialize\.?$/;
const UPDATE_CMD_IN_TEXT = /Run `([^`]+)` in a terminal to update it/;
const SIGNIN_CMD_IN_TEXT = /run `([^`]+)` (?:in a terminal )?to (?:check and )?sign in/i;

/** Recognizes both the current and legacy (`<Agent> didn't answer initialize`) ACP startup handshake timeout messages. */
export function parseAcpInitTimeout(error: string): AcpInitTimeoutParsed | undefined {
  const trimmed = error.trim();
  const modern = NEW_INIT_TIMEOUT.exec(trimmed);
  if (modern) {
    const updateCommand = UPDATE_CMD_IN_TEXT.exec(trimmed)?.[1]?.trim();
    const signInCommand = SIGNIN_CMD_IN_TEXT.exec(trimmed)?.[1]?.trim();
    const output = modern[3]?.trim();
    return {
      title: modern[1]!.trim(),
      command: modern[2]!.trim(),
      ...(updateCommand ? { updateCommand } : {}),
      ...(signInCommand ? { signInCommand } : {}),
      ...(output ? { output } : {}),
    };
  }
  const legacy = LEGACY_INIT_TIMEOUT.exec(trimmed);
  if (legacy) {
    return { title: legacy[1]!.trim() };
  }
  return undefined;
}

/** Builds localized title, resolved terminal commands, and plain-text guidance for an ACP startup timeout. */
export function describeAcpInitTimeout(
  error: string,
  translate: (key: string, values?: Record<string, string | number>) => string,
  context?: AcpInitTimeoutContext,
): AcpInitTimeoutDescribed | undefined {
  const parsed = parseAcpInitTimeout(error);
  if (!parsed) return undefined;
  const name = context?.title || parsed.title;
  const command = parsed.command || context?.command || name;
  const updateCommand = context?.updateCommand || parsed.updateCommand;
  const signInCommand = context?.signInCommand || parsed.signInCommand;
  const title = translate("settings.agentInitTimeoutTitle", { name });
  const body = translate("settings.agentInitTimeoutBody", { command });
  const fix =
    updateCommand && signInCommand
      ? translate("settings.agentInitTimeoutFixBoth", { update: updateCommand, signIn: signInCommand })
      : updateCommand
        ? translate("settings.agentInitTimeoutFixUpdate", { update: updateCommand })
        : signInCommand
          ? translate("settings.agentInitTimeoutFixSignIn", { signIn: signInCommand })
          : "";
  const outputLine = parsed.output ? translate("settings.agentInitTimeoutOutput", { output: parsed.output }) : "";
  const summaryText = [body, fix, outputLine].filter(Boolean).join(" ");
  return {
    title,
    command,
    ...(updateCommand ? { updateCommand } : {}),
    ...(signInCommand ? { signInCommand } : {}),
    ...(parsed.output ? { output: parsed.output } : {}),
    summaryText,
  };
}
