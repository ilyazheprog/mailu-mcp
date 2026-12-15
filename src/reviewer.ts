#!/usr/bin/env node
import { generateKeyPairSync, createPrivateKey } from "node:crypto";
import { readFile, writeFile, lstat, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { createInterface } from "node:readline/promises";
import { signReview, hash, type Review } from "./approval.js";
import { assert, publicError } from "./errors.js";

async function main() {
  process.umask(0o077);
  const [command, file, keyFile] = process.argv.slice(2);
  const wordsMode = command === "approve-words";
  if (command === "keygen") {
    assert(
      file && keyFile,
      "USAGE",
      "Usage: reviewer keygen PRIVATE_KEY_FILE PUBLIC_KEY_FILE (on the isolated reviewer host/account).",
    );
    const keys = generateKeyPairSync("ed25519");
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await mkdir(dirname(keyFile), { recursive: true, mode: 0o700 });
    await writeFile(
      file,
      keys.privateKey.export({ type: "pkcs8", format: "pem" }),
      { flag: "wx", mode: 0o600 },
    );
    await writeFile(
      keyFile,
      keys.publicKey.export({ type: "spki", format: "pem" }),
      { flag: "wx", mode: 0o644 },
    );
    process.stdout.write(
      "Created Ed25519 keys. Install only the public key on the MCP host. Keep the private key inaccessible to the AI client and its shell tools.\n",
    );
    return;
  }
  assert(
    (command === "approve" || wordsMode) && file && keyFile,
    "USAGE",
    "Usage: reviewer approve REVIEW_JSON PRIVATE_KEY_FILE (human-operated terminal only).\n       reviewer approve-words REVIEW_JSON PRIVATE_KEY_FILE (Russian phrase, human-operated terminal only).",
  );
  assert(
    process.stdin.isTTY && process.stdout.isTTY,
    "HUMAN_REVIEW_REQUIRED",
    "Approval requires a human terminal. Piped input and scripted --yes approvals are forbidden.",
  );
  const review = JSON.parse(await readFile(file, "utf8")) as Review;
  assert(
    review.approval.snapshot_hash === hash(review.snapshot),
    "INVALID_REVIEW",
    "Review content does not match its recorded hash.",
  );
  const stat = await lstat(keyFile);
  assert(
    stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0,
    "UNSAFE_PRIVATE_KEY",
    "Private key must be a regular, private 0600 file on the isolated reviewer host/account.",
  );
  const key = createPrivateKey(await readFile(keyFile));
  assert(
    key.asymmetricKeyType === "ed25519",
    "INVALID_PRIVATE_KEY",
    "Approval key must be Ed25519.",
  );
  // Print the complete review as escaped JSON. ANSI and bidirectional controls cannot alter the terminal display.
  const displayed = JSON.stringify(review, null, 2).replace(
    /[\u202a-\u202e\u2066-\u2069]/g,
    (character) =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  process.stdout.write(
    `Inspect every recipient, body and attachment below. No content is truncated.\n${displayed}\n`,
  );
  const phrase = wordsMode
    ? `ОДОБРЯЮ ${review.approval.action.toUpperCase()} ${review.approval.target} ${review.approval.snapshot_hash}`
    : `APPROVE ${review.approval.action.toUpperCase()} ${review.approval.target} ${review.approval.snapshot_hash}`;
  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const answer = await terminal.question(
      `\nTo approve this exact operation, type exactly:\n${phrase}\n> `,
    );
    assert(answer === phrase, "NOT_APPROVED", "Operation was not approved.");
    const token = signReview(review, key);
    process.stdout.write(
      `\nConfirmation token (single use; expires ${new Date(review.approval.expires_at).toISOString()}):\n${token}\n`,
    );
  } finally {
    terminal.close();
  }
}
main().catch((error) => {
  process.stderr.write(JSON.stringify(publicError(error)) + "\n");
  process.exitCode = 1;
});
