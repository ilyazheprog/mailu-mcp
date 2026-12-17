import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MailService } from "../src/service.js";
import { signReview } from "../src/approval.js";
import { loadConfig } from "../src/config.js";
import { startupGrants } from "../src/permissions.js";
import {
  listVaultProfiles,
  setDeleteMode,
  writeVaultProfile,
} from "../src/profiles.js";
import { setup, email } from "./helpers.js";

const send = "--allow-unsigned-send",
  remove = "--allow-unsigned-delete";
test("capabilities require an exact profile name and independent explicit switches", () => {
  assert.deepEqual(startupGrants([], "work", "full"), {
    send: false,
    remove: false,
  });
  assert.deepEqual(
    startupGrants([send, "work", remove, "work"], "work", "trash"),
    { send: true, remove: true },
  );
  for (const args of [
    [send],
    [send, "*"],
    [send, "home"],
    [send, "work", send, "work"],
    ["--read-only", send, "work"],
    ["--other", "work"],
    [remove, "work", send, "home"],
  ])
    assert.throws(() => startupGrants(args, "work", "full"), {
      code: "CONFIG_ERROR",
    });
  assert.throws(() => startupGrants([remove, "work"], "work", "deny"));
  assert.throws(() => startupGrants([send, "default"], undefined, "full"));
});

test("Trash and permanent deletion enforce the policy before review and execution", async (t) => {
  const f = await setup();
  t.after(() => f.cleanup());
  f.gateway.messages = [email()];
  f.config.deleteMode = "deny";
  for (const permanent of [false, true]) {
    await assert.rejects(f.service.requestDelete("INBOX", 1, "42", permanent), {
      code: "DELETE_FORBIDDEN",
    });
    await assert.rejects(
      f.service.deleteEmail("INBOX", 1, "42", permanent, undefined),
      { code: "DELETE_FORBIDDEN" },
    );
  }
  assert.equal(f.gateway.calls.length, 0);
  f.config.deleteMode = "trash";
  await assert.rejects(f.service.requestDelete("INBOX", 1, "42", true), {
    code: "DELETE_FORBIDDEN",
  });
  const review = await f.service.requestDelete("INBOX", 1, "42", false);
  const token = signReview(review.review, f.keys.privateKey);
  f.config.imap.username = "different@example.test";
  await assert.rejects(f.service.deleteEmail("INBOX", 1, "42", false, token), {
    code: "STALE_CONFIRMATION",
  });
  f.config.imap.username = "alex@example.test";
  f.config.deleteMode = "deny";
  await assert.rejects(f.service.deleteEmail("INBOX", 1, "42", false, token), {
    code: "DELETE_FORBIDDEN",
  });
  f.config.deleteMode = "trash";
  const svc = new MailService(
    f.config,
    f.storage,
    f.gateway,
    f.sender,
    startupGrants([remove, "test"], "test", "trash"),
  );
  await assert.rejects(svc.deleteEmail("INBOX", 1, "42", true, undefined), {
    code: "DELETE_FORBIDDEN",
  });
  await assert.rejects(svc.deleteEmail("INBOX", 1, "42", false, "bad"), {
    code: "INVALID_CONFIRMATION",
  });
  await assert.rejects(svc.sendDraft("unknown", undefined), {
    code: "APPROVAL_REQUIRED",
  });
  for (const name of ["Trash", "trash/rules", "TRASH.hidden"])
    await assert.rejects(svc.moveEmail("INBOX", 1, "42", name), {
      code: "APPROVAL_REQUIRED",
    });
  await svc.deleteEmail("INBOX", 1, "42", false, undefined);
  f.config.deleteMode = "full";
  await svc.deleteEmail("INBOX", 1, "42", true, undefined);
  assert.deepEqual(
    f.gateway.calls
      .filter((c) => ["delete", "trash"].includes(c.operation))
      .map((c) => c.operation),
    ["trash", "delete"],
  );
});

test("unsigned send still requires the correct revision, complete preflight and atomic reservation", async (t) => {
  const f = await setup();
  t.after(() => f.cleanup());
  const svc = new MailService(
    f.config,
    f.storage,
    f.gateway,
    f.sender,
    startupGrants([send, "test"], "test", "full"),
  );
  const id = await f.draft();
  await assert.rejects(svc.deleteEmail("INBOX", 1, "42", true, undefined), {
    code: "APPROVAL_REQUIRED",
  });
  await assert.rejects(f.service.sendDraft(id, undefined, undefined, 1), {
    code: "APPROVAL_REQUIRED",
  });
  await assert.rejects(svc.sendDraft(id, "bad", undefined, 1), {
    code: "INVALID_CONFIRMATION",
  });
  for (const rev of [undefined, 2])
    await assert.rejects(svc.sendDraft(id, undefined, undefined, rev), {
      code: "STALE_REVISION",
    });
  f.gateway.complete = false;
  await assert.rejects(svc.sendDraft(id, undefined, undefined, 1), {
    code: "INCOMPLETE_SAFETY_CHECK",
  });
  f.gateway.complete = true;
  f.storage.block("test@example.test", "stop");
  await assert.rejects(svc.sendDraft(id, undefined, undefined, 1), {
    code: "CONTACT_BLOCKED",
  });
  f.storage.unblock("test@example.test");
  assert.equal(f.sender.calls, 0);
  await svc.sendDraft(id, undefined, undefined, 1);
  await assert.rejects(svc.sendDraft(id, undefined, undefined, 1), {
    code: "DRAFT_LOCKED",
  });
  assert.equal(f.sender.calls, 1);
});

test("two simultaneous stdio clients have distinct scopes, policies and schemas", async (t) => {
  const f = await setup();
  t.after(() => f.cleanup());
  const env = {
    PATH: process.env.PATH!,
    MAILU_VAULT_FILE: join(f.directory, "profiles.vault"),
    MAILU_VAULT_KEY_FILE: join(f.directory, "key"),
    LOG_LEVEL: "error",
    MAILU_DELETE_MODE: "full",
  };
  for (const name of ["work", "home"]) {
    const user = name + "@example.test";
    writeVaultProfile(
      env,
      {
        name,
        smtp_host: "localhost",
        smtp_port: 465,
        smtp_security: "implicit_tls",
        smtp_username: user,
        imap_host: "localhost",
        imap_port: 993,
        imap_username: user,
        mail_from_address: user,
        mail_from_name: "",
        allowed_from_addresses: [],
      },
      "fake",
      "fake",
    );
  }
  assert.throws(() => setDeleteMode(env, "work", "invalid"));
  setDeleteMode(env, "work", "trash");
  assert.deepEqual(
    listVaultProfiles(env).map((x) => [x.name, x.delete_mode]),
    [
      ["home", "deny"],
      ["work", "trash"],
    ],
  );
  const connect = async (name: string, args: string[]) => {
    const settings = { ...env, MAILBOX_PROFILE: name };
    const config = loadConfig(settings);
    assert.equal(config.mailboxScope, name);
    const c = new Client({ name, version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(process.cwd(), "dist/src/main.js"), ...args],
      env: settings,
      cwd: f.directory,
      stderr: "pipe",
    });
    await c.connect(transport);
    t.after(() => c.close());
    return (await c.listTools()).tools;
  };
  const [work, home] = await Promise.all([
    connect("work", [remove, "work"]),
    connect("home", [send, "home"]),
  ]);
  for (const tools of [work, home])
    assert.ok(!tools.some((x) => x.name.includes("mailbox_profile")));
  assert.ok(!home.some((x) => x.name === "request_send_confirmation"));
  assert.ok(!work.some((x) => x.name === "request_delete_confirmation"));
  assert.ok(!home.some((x) => x.name.includes("delete")));
  assert.ok(
    !work
      .find((x) => x.name === "delete_email")!
      .inputSchema.required!.includes("confirmation_token"),
  );
  assert.ok(
    work
      .find((x) => x.name === "send_draft")!
      .inputSchema.required!.includes("confirmation_token"),
  );
  assert.ok(
    !home
      .find((x) => x.name === "send_draft")!
      .inputSchema.required!.includes("confirmation_token"),
  );
});

test("attachment limits are local to each server and rechecked for pending drafts", async (t) => {
  const f = await setup();
  t.after(() => f.cleanup());
  const env = {
    SMTP_HOST: "localhost",
    IMAP_HOST: "localhost",
    SMTP_USERNAME: "local@example.test",
    IMAP_USERNAME: "local@example.test",
    SMTP_PASSWORD: "fake",
    IMAP_PASSWORD: "fake",
    MAIL_FROM_ADDRESS: "local@example.test",
    MAILU_VAULT_FILE: join(f.directory, "unused"),
    MAILU_VAULT_KEY_FILE: join(f.directory, "unused.key"),
  };
  const config = loadConfig({
    ...env,
    MAX_ATTACHMENTS: "1",
    MAX_ATTACHMENT_MB: "2",
    MAX_MESSAGE_MB: "6",
    ALLOWED_ATTACHMENT_TYPES: "IMAGE/PNG, application/pdf,image/png",
  });
  assert.equal(config.maxAttachmentBytes, 2 * 1024 * 1024);
  assert.equal(config.maxMessageBytes, 6 * 1024 * 1024);
  assert.deepEqual(config.attachmentTypes, ["image/png", "application/pdf"]);
  assert.deepEqual(
    loadConfig({ ...env, ALLOWED_ATTACHMENT_TYPES: "" }).attachmentTypes,
    [],
  );
  for (const invalid of [
    { MAX_ATTACHMENTS: "0" },
    { MAX_ATTACHMENT_MB: "-1" },
    { MAX_MESSAGE_MB: "abc" },
    { ALLOWED_ATTACHMENT_TYPES: "image/*" },
  ])
    assert.throws(() => loadConfig({ ...env, ...invalid }), {
      code: "CONFIG_ERROR",
    });
  const ids = await Promise.all(
    ["a.pdf", "b.pdf"].map(
      async (name) =>
        (
          await f.service.attachments.register(
            Buffer.from("%PDF-1.7"),
            name,
            "application/pdf",
          )
        ).id,
    ),
  );
  const draft = {
    to: ["reader@example.test"],
    subject: "Attachments",
    text_body: "See files",
    attachments: ids,
  };
  const { draft_id } = await f.service.createDraft(draft);
  f.config.maxAttachments = config.maxAttachments;
  await assert.rejects(f.service.requestSend(draft_id), {
    code: "INVALID_ATTACHMENTS",
  });
  await assert.rejects(f.service.createDraft(draft), {
    code: "INVALID_ATTACHMENTS",
  });
});

test("query, recipient, body and rate limits also apply to unsigned access", async (t) => {
  const f = await setup();
  t.after(() => f.cleanup());
  const svc = new MailService(f.config, f.storage, f.gateway, f.sender, {
    send: true,
    remove: false,
  });
  f.config.maxEmailsPerHour = 1;
  f.config.maxPageSize = 8;
  f.config.pageSize = 3;
  f.config.maxSearchChars = 4;
  await svc.listEmails({});
  assert.equal((f.gateway.calls.at(-1)!.params as { limit: number }).limit, 3);
  await assert.rejects(svc.listEmails({ text: "excess" }), {
    code: "INVALID_INPUT",
  });
  await assert.rejects(svc.listEmails({ limit: 9 }), { code: "INVALID_INPUT" });
  const draft = await svc.createDraft({
    to: ["one@example.test", "two@example.test"],
    text_body: "Example",
    subject: "First",
  });
  f.config.maxRecipients = 1;
  await assert.rejects(svc.sendDraft(draft.draft_id, undefined, undefined, 1), {
    code: "RECIPIENT_LIMIT",
  });
  f.config.maxRecipients = 2;
  f.config.maxBodyChars = 3;
  await assert.rejects(svc.sendDraft(draft.draft_id, undefined, undefined, 1), {
    code: "MESSAGE_TOO_LARGE",
  });
  f.config.maxBodyChars = 500;
  await svc.sendDraft(draft.draft_id, undefined, undefined, 1);
  await assert.rejects(
    svc.sendDraft(await f.draft(), undefined, undefined, 1),
    { code: "RATE_LIMIT" },
  );
  assert.equal(f.sender.calls, 1);
});
