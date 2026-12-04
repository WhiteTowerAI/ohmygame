// The name an OhMyGame account shows in Community, in games and in the apps. Names need not
// be unique. A copy of ohmygame-cloud's packages/contracts/src/account-names.ts, so the app
// refuses the names the Cloud would; change both together.

/** In code points, as the database counts them. */
export const ACCOUNT_NAME_MAX_LENGTH = 24;
/** Renames an account may make a day. */
export const ACCOUNT_RENAMES_PER_DAY = 5;

/** Names that would pass for OhMyGame speaking, compared without case, spaces or punctuation. */
const RESERVED_PARTS = ["ohmygame", "official", "官方", "管理员", "客服"];

export type AccountNameProblem = "empty" | "long" | "characters" | "reserved";

/** How a person's input is stored: composed, with runs of spaces made one and trimmed. */
export function normalizeAccountName(value: string): string {
  return value.normalize("NFC").replace(/\s+/gu, " ").trim();
}

/** Why a normalized name can't be chosen, or undefined when it can. */
export function accountNameProblem(name: string): AccountNameProblem | undefined {
  if (!name) return "empty";
  if (Array.from(name).length > ACCOUNT_NAME_MAX_LENGTH) return "long";
  // Control and invisible formatting characters, such as direction overrides, can make a
  // name read as another. The zero-width joiner stays for emoji sequences.
  if (/[\p{Cc}\p{Cf}\p{Co}]/u.test(name.replace(/\u200d/gu, ""))) return "characters";
  // Joiners and combining marks are dropped too, so an invisible one can't split a word.
  const compact = name.toLowerCase().replace(/[\s\p{P}\p{S}\p{M}\u200d]/gu, "");
  if (RESERVED_PARTS.some((part) => compact.includes(part))) return "reserved";
  return undefined;
}
