// Verifies Tauri/minisign Ed25519 signatures on update archives without external dependencies, including binding the
// archive to its signed version (`trusted comment: ... version:<version>`) to prevent downgrade/swap attacks.
import { createHash, createPublicKey, verify } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";

// ASN.1 SPKI prefix for a 32-byte raw Ed25519 public key.
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function decodeBlock(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("untrusted comment:")) return trimmed;
  return Buffer.from(trimmed, "base64").toString("utf8").trim();
}

export interface ParsedPublicKey {
  keyId: Buffer;
  key: ReturnType<typeof createPublicKey>;
}

/** Parses a minisign public key (base64-encoded `.pub` block, raw 2-line `.pub` text, or a single-line `RW...` key). */
export function parseMinisignPublicKey(raw: string): ParsedPublicKey {
  let decoded = Buffer.from(raw.trim(), "base64");
  if (decoded.length !== 42 || decoded[0] !== 0x45 || decoded[1] !== 0x64) {
    const lines = decodeBlock(raw)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const encoded = lines.length >= 2 && lines[0]!.startsWith("untrusted comment:") ? lines[1]! : (lines[0] ?? "");
    decoded = Buffer.from(encoded, "base64");
  }
  // Minisign Ed25519 public keys start with ASCII "Ed" (0x45, 0x64), which base64-encodes to "RW...".
  if (decoded.length !== 42 || decoded[0] !== 0x45 || decoded[1] !== 0x64) {
    throw new Error("Invalid update public key.");
  }
  const keyId = decoded.subarray(2, 10);
  const rawKey = decoded.subarray(10, 42);
  const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, rawKey]), format: "der", type: "spki" });
  return { keyId, key };
}

function blake2b512File(file: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const hash = createHash("blake2b512");
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest()))
      .on("error", reject);
  });
}

/** Extracts the signed version (`version:<v>`) from a minisign trusted comment, if present. */
export function signedVersionFromComment(comment: string): string | undefined {
  for (const field of comment.split("\t")) {
    if (field.startsWith("version:")) return field.slice("version:".length).trim().replace(/^v/, "") || undefined;
  }
  return undefined;
}

/**
 * Verifies a minisign/Tauri signature over `file` against `publicKeyRaw`. When `expectedVersion` is given, also
 * enforces that the cryptographically signed trusted comment binds that exact version (`requireSignedVersion`).
 */
export async function verifyMinisignFile(file: string, signatureRaw: string, publicKeyRaw: string, expectedVersion?: string): Promise<void> {
  const { keyId: expectedKeyId, key } = parseMinisignPublicKey(publicKeyRaw);
  const lines = decodeBlock(signatureRaw).split(/\r?\n/);
  if (lines.length < 4 || !lines[0]!.startsWith("untrusted comment:") || !lines[2]!.startsWith("trusted comment:")) {
    throw new Error("Invalid update signature format.");
  }
  const sigBlock = Buffer.from(lines[1]!.trim(), "base64");
  if (sigBlock.length !== 74) throw new Error("Invalid update signature length.");
  const prehashed = sigBlock[0] === 0x45 && sigBlock[1] === 0x44; // "ED"
  const legacy = sigBlock[0] === 0x45 && sigBlock[1] === 0x64; // "Ed"
  if (!prehashed && !legacy) throw new Error("Unsupported update signature algorithm.");
  const keyId = sigBlock.subarray(2, 10);
  if (!keyId.equals(expectedKeyId)) throw new Error("Update signature key does not match this app's signing key.");
  const signature = sigBlock.subarray(10, 74);

  const payload = prehashed ? await blake2b512File(file) : await readFile(file);
  if (!verify(null, payload, key, signature)) {
    throw new Error("Update signature verification failed. Nothing was changed.");
  }

  const trustedComment = lines[2]!.slice("trusted comment:".length).trim();
  const globalSig = Buffer.from(lines[3]!.trim(), "base64");
  if (globalSig.length !== 64 || !verify(null, Buffer.concat([signature, Buffer.from(trustedComment, "utf8")]), key, globalSig)) {
    throw new Error("Update signature trusted comment verification failed. Nothing was changed.");
  }

  if (expectedVersion !== undefined) {
    const signedVersion = signedVersionFromComment(trustedComment);
    const want = expectedVersion.trim().replace(/^v/, "");
    if (!signedVersion) throw new Error("Update signature does not bind a version. Nothing was changed.");
    if (signedVersion !== want) throw new Error(`Update signature is for version ${signedVersion}, not ${want}. Nothing was changed.`);
  }
}
