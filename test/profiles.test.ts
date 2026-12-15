import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  listProfiles,
  profileMetadata,
  removeProfile,
  selectedProfileValues,
  writeProfile,
  type MailboxProfile,
} from "../src/profiles.js";

test("local mailbox profiles keep passwords in private files and load selected connection values", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mailu-profiles-"));
  t.after(async () => {
    const { rm } = await import("node:fs/promises");
    await rm(root, { recursive: true, force: true });
  });
  const profile: MailboxProfile = {
    name: "work",
    smtp_host: "smtp.example.test",
    smtp_port: 465,
    smtp_username: "alex@example.test",
    smtp_security: "implicit_tls",
    imap_host: "imap.example.test",
    imap_port: 993,
    imap_username: "alex@example.test",
    mail_from_address: "alex@example.test",
    mail_from_name: "Alex — Example Studio",
    allowed_from_addresses: [],
  };
  await writeProfile(root, profile, "smtp-secret", "imap-secret");
  const summaries = await listProfiles(root);
  assert.equal(summaries.length, 1);
  assert.deepEqual(profileMetadata(summaries[0]!), profile);
  const values = selectedProfileValues({
    MAILBOX_PROFILE: "work",
    MAILBOX_PROFILES_DIR: root,
    MAILU_VAULT_FILE: join(root, "unused.vault"),
    MAILU_VAULT_KEY_FILE: join(root, "unused.key"),
  });
  assert.equal(values.SMTP_PASSWORD, "smtp-secret");
  assert.equal(values.IMAP_PASSWORD, "imap-secret");
  assert.equal(values.SMTP_HOST, profile.smtp_host);
  assert.equal(values.MAIL_FROM_NAME, profile.mail_from_name);
  assert.equal(
    (await stat(join(root, "work", "smtp_password"))).mode & 0o077,
    0,
  );
  assert.equal(
    (await stat(join(root, "work", "imap_password"))).mode & 0o077,
    0,
  );
  await removeProfile(root, "work");
  assert.deepEqual(await listProfiles(root), []);
});

test("profile names cannot escape the profile directory", async () => {
  await assert.rejects(
    writeProfile(
      "/tmp/mailu-profile-test",
      {
        name: "../escape",
        smtp_host: "smtp.example.test",
        smtp_port: 465,
        smtp_username: "a@example.test",
        smtp_security: "implicit_tls",
        imap_host: "imap.example.test",
        imap_port: 993,
        imap_username: "a@example.test",
        mail_from_address: "a@example.test",
        mail_from_name: "A",
        allowed_from_addresses: [],
      },
      "smtp",
      "imap",
    ),
    { code: "CONFIG_ERROR" },
  );
});
