import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { EncryptedVault } from "../src/vault.js";
import {
  updateVaultProfilePasswords,
  writeVaultProfile,
} from "../src/profiles.js";
import { loadConfig } from "../src/config.js";
import { FileStorage } from "../src/file-storage.js";

test("mailbox credentials and workflow state stay in authenticated ciphertext", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mailu-vault-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = {
    MAILU_VAULT_FILE: join(root, "mailu.vault"),
    MAILU_VAULT_KEY_FILE: join(root, "vault.key"),
  };
  writeVaultProfile(
    env,
    {
      name: "work",
      smtp_host: "smtp.example.test",
      smtp_port: 465,
      smtp_username: "alex@example.test",
      smtp_security: "implicit_tls" as const,
      imap_host: "imap.example.test",
      imap_port: 993,
      imap_username: "alex@example.test",
      mail_from_address: "alex@example.test",
      mail_from_name: "Alex",
      allowed_from_addresses: [],
    },
    "smtp-secret",
    "imap-secret",
  );
  const bytes = await readFile(env.MAILU_VAULT_FILE);
  assert.ok(!bytes.includes("smtp-secret"));
  assert.ok(!bytes.includes("alex@example.test"));
  const keys = generateKeyPairSync("ed25519"),
    publicKey = keys.publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
  const config = loadConfig({ ...env, APPROVAL_PUBLIC_KEY: publicKey });
  assert.equal(config.smtp.password, "smtp-secret");
  assert.equal(config.imap.password, "imap-secret");
  assert.equal(config.storageBackend, "encrypted_file");
  assert.equal(config.mailboxScope, "work");
  updateVaultProfilePasswords(env, "work", "smtp-rotated", "imap-rotated");
  const rotated = loadConfig({ ...env, APPROVAL_PUBLIC_KEY: publicKey });
  assert.equal(rotated.smtp.password, "smtp-rotated");
  assert.equal(rotated.imap.password, "imap-rotated");
  const first = new FileStorage(
    new EncryptedVault(env.MAILU_VAULT_FILE, env.MAILU_VAULT_KEY_FILE),
    "work",
  );
  const draft = first.createDraft({
    to: ["test@example.test"],
    cc: [],
    bcc: [],
    subject: "Тест",
    text_body: "Привет",
    html_body: "",
    attachments: [],
    in_reply_to: "",
    references: [],
    company: "",
    recipient_uncertainty: "",
  });
  first.close();
  const second = new FileStorage(
    new EncryptedVault(env.MAILU_VAULT_FILE, env.MAILU_VAULT_KEY_FILE),
    "work",
  );
  assert.equal(second.draft(draft.id).content.text_body, "Привет");
  second.close();
  const tampered = Buffer.from(bytes);
  tampered[tampered.length - 1]! ^= 1;
  await writeFile(env.MAILU_VAULT_FILE, tampered);
  assert.throws(
    () => new EncryptedVault(env.MAILU_VAULT_FILE, env.MAILU_VAULT_KEY_FILE),
    { code: "VAULT_AUTH_FAILED" },
  );
});
