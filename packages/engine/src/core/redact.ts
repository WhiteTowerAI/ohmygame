// Shared secret redaction for doctor bundles, chat diagnostics, account transport errors, and plugin logs.

export interface RedactOptions {
  /** Known secret strings to replace wherever they appear. */
  known?: readonly (string | undefined)[];
  /** Replacement placeholder (defaults to `"[redacted]"`). */
  replacement?: string;
  /** Minimum length for `known` values before exact replacement (defaults to 6). */
  minKnownLength?: number;
}

/**
 * Replaces known secrets and common credential patterns (JWTs, Bearer/Basic headers, vendor/GitHub/OhMyGame tokens,
 * URL userinfo passwords, query-string secrets, and key-value/JSON credential fields).
 */
export function redactSecrets(text: string, options: RedactOptions = {}): string {
  const replacement = options.replacement ?? "[redacted]";
  const minKnownLength = options.minKnownLength ?? 6;
  let clean = text;
  for (const value of options.known ?? []) {
    if (value && value.length >= minKnownLength) clean = clean.split(value).join(replacement);
  }
  return clean
    .replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, replacement)
    .replace(/\b(Bearer|Basic)\s+[\w.~+/=-]{6,}/gi, `$1 ${replacement}`)
    .replace(
      /\b(?:sk-(?:proj-|ant-|live-|test-)?[\w-]{8,}|sb_secret_[\w-]{16,}|(?:pk|rk|key|fal|xi|gsk|r8|xai|msy|tsk)[-_][\w-]{16,}|AIza[\w-]{20,}|gh[pousr]_[\w]{20,}|github_pat_[\w]{20,}|xox[baprs]-[\w-]{8,}|AKIA[\w-]{8,}|omg_[\w-]{8,})/g,
      replacement,
    )
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s?#@:]*:)[^/\s?#@]+@/gi, `$1${replacement}@`)
    .replace(/([?&](?:api[_-]?key|apikey|key|token|access_token|refresh_token|secret|auth|password|passwd|sig|signature|code)=)[^&#\s]+/gi, `$1${replacement}`)
    .replace(
      /(\b(?:authorization|proxy-authorization|x-api-key|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|client_secret|secret|password|passwd)["']?\s*[:=]\s*["']?(?:(?:Bearer|Basic)\s+)?)[^\s&#"',;{}]+/gi,
      `$1${replacement}`,
    )
    .replace(/([?&;\s"']?(?:token|signature|sig|auth_code|code_verifier)["']?\s*[=:]\s*["']?)[^\s&#"',;}]{6,}/gi, `$1${replacement}`);
}
