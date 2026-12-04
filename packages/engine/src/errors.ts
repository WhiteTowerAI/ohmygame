import type { ErrorBody, ErrorCode, InputIssue } from "@omg/protocol";

/** An error an entry or the engine reports to the caller as it is. */
export class EngineError extends Error {
  readonly code: ErrorCode;
  readonly next?: string;
  readonly retryable: boolean;
  readonly issues?: InputIssue[];

  constructor(code: ErrorCode, message: string, options: { next?: string; retryable?: boolean; issues?: InputIssue[] } = {}) {
    super(message);
    this.code = code;
    this.next = options.next;
    this.retryable = options.retryable ?? (code === "unavailable");
    this.issues = options.issues;
  }

  toBody(): ErrorBody {
    return {
      code: this.code,
      message: this.message,
      ...(this.next ? { next: this.next } : {}),
      retryable: this.retryable,
      ...(this.issues ? { issues: this.issues } : {}),
    };
  }
}

/** Anything thrown, as the body a caller sees. Unexpected errors keep their message, never a stack. */
export function errorBody(cause: unknown): ErrorBody {
  if (cause instanceof EngineError) return cause.toBody();
  const message = cause instanceof Error ? cause.message : String(cause);
  return { code: "failed", message, retryable: false };
}
