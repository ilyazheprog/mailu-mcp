import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync } from "node:crypto";
import type { Config } from "../src/config.js";
import type { Email, Query, SearchResult } from "../src/model.js";
import type { MailGateway, Sender, SMTPResult } from "../src/mail.js";
import { Storage } from "../src/storage.js";
import { MailService } from "../src/service.js";
import { signReview } from "../src/approval.js";

export function email(overrides: Partial<Email> = {}): Email {
  return {
    folder: "INBOX",
    uid: 1,
    uid_validity: "42",
    subject: "Advertising",
    from: ["test@example.test"],
    to: ["alex@example.test"],
    cc: [],
    reply_to: [],
    date: "2026-10-01T12:00:00+00:00",
    unread: true,
    flagged: false,
    message_id: "<original@example.test>",
    in_reply_to: "",
    references: [],
    text_body: "Привет, обсудим рекламу?",
    html_body: "",
    attachments: [],
    raw_sha256: "a".repeat(64),
    ...overrides,
  };
}
export class FixtureGateway implements MailGateway {
  messages: Email[] = [];
  complete = true;
  calls: { operation: string; params: object }[] = [];
  appendError: Error | undefined;
  failRead: Error | undefined;
  async call<T>(operation: string, params: object = {}): Promise<T> {
    this.calls.push({ operation, params });
    if (operation === "index")
      return {
        messages: structuredClone(this.messages),
        complete: this.complete,
        next_offset: null,
        scanned: this.messages.length,
        skipped: 0,
      } as T;
    if (operation === "append") {
      if (this.appendError) throw this.appendError;
      return {
        folder:
          (params as { kind: string }).kind === "sent" ? "Sent" : "Drafts",
        uid: this.calls.length,
        uid_validity: "42",
      } as T;
    }
    if (operation === "retire_draft")
      return { retired: true, pending_expunge: false } as T;
    if (operation === "special")
      return {
        folder: (params as { kind: string }).kind === "sent" ? "Sent" : "Trash",
      } as T;
    if (operation === "test")
      return {
        connected: true,
        tls: true,
        authenticated_account: "alex@example.test",
      } as T;
    return { done: true } as T;
  }
  async search(query: Query): Promise<SearchResult> {
    this.calls.push({ operation: "search", params: query });
    const messages = this.messages.filter(
      (message) =>
        (!query.folder || message.folder === query.folder) &&
        (!query.from ||
          message.from.some((from) => from.includes(query.from!))) &&
        (!query.to ||
          [...message.to, ...message.cc, ...(message.bcc ?? [])].includes(
            query.to,
          )) &&
        (!query.message_id || message.message_id === query.message_id) &&
        (!query.text ||
          `${message.subject} ${message.text_body}`
            .toLowerCase()
            .includes(query.text.toLowerCase())),
    );
    return {
      messages: structuredClone(messages),
      complete: this.complete,
      next_offset: null,
      scanned: messages.length,
      skipped: 0,
    };
  }
  async read(
    folder: string,
    uid: number,
    uidValidity?: string,
  ): Promise<Email> {
    if (this.failRead) throw this.failRead;
    const message = this.messages.find(
      (message) =>
        message.folder === folder &&
        message.uid === uid &&
        (!uidValidity || message.uid_validity === uidValidity),
    );
    if (!message) throw new Error("Missing fixture email");
    return structuredClone(message);
  }
  async mailboxes() {
    return [
      {
        name: "INBOX",
        total_messages: this.messages.length,
        unread_messages: 1,
        flags: [],
      },
    ];
  }
}
export class FixtureSender implements Sender {
  calls = 0;
  error: unknown;
  raw?: Buffer;
  async send(raw: Buffer): Promise<SMTPResult> {
    this.calls++;
    this.raw = raw;
    if (this.error) throw this.error;
    return { accepted: ["test@example.test"], rejected: [] };
  }
  async test() {
    return {
      connected: true,
      tls: true,
      authenticated_account: "alex@example.test",
    };
  }
}
export async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "mailu-test-"));
  const keys = generateKeyPairSync("ed25519");
  const config: Config = {
    smtp: {
      host: "localhost",
      port: 465,
      username: "alex@example.test",
      password: "FAKE_SMTP_PASSWORD",
      security: "implicit_tls",
    },
    imap: {
      host: "localhost",
      port: 993,
      username: "alex@example.test",
      password: "FAKE_IMAP_PASSWORD",
      security: "implicit_tls",
    },
    from: { address: "alex@example.test", name: "Алексей — Example Studio" },
    aliases: [],
    databasePath: join(directory, "mail.sqlite"),
    storageBackend: "sqlite",
    statePath: join(directory, "mailu.vault"),
    stateKeyFile: join(directory, "mailu.key"),
    mailboxScope: "test",
    profileName: "test",
    deleteMode: "full",
    attachmentsDir: join(directory, "attachments"),
    publicKey: keys.publicKey
      .export({ type: "spki", format: "pem" })
      .toString(),
    logLevel: "error",
    maxAttachments: 50,
    maxPageSize: 200,
    pageSize: 20,
    maxSearchChars: 1000,
    maxBodyChars: 2097152,
    maxAttachmentBytes: 1024 * 1024,
    maxMessageBytes: 4 * 1024 * 1024,
    maxRecipients: 5,
    maxEmailsPerHour: 10,
    maxScan: 1000,
    timeoutMs: 3000,
    confirmationSeconds: 300,
    attachmentTypes: ["application/pdf", "image/png", "image/jpeg"],
    folders: {},
    python: "python3",
  };
  let storage = new Storage(config.databasePath);
  const gateway = new FixtureGateway(),
    sender = new FixtureSender();
  const service = new MailService(config, storage, gateway, sender);
  await service.attachments.initialize();
  return {
    directory,
    config,
    keys,
    storage,
    gateway,
    sender,
    service,
    async draft(text = "Реклама для вашей игры") {
      return (
        await service.createDraft({
          to: ["test@example.test"],
          subject: "Example Studio",
          text_body: text,
        })
      ).draft_id;
    },
    async approved(id: string) {
      const result = await service.requestSend(id);
      return { ...result, token: signReview(result.review, keys.privateKey) };
    },
    reopen() {
      storage.close();
      storage = new Storage(config.databasePath);
      return new MailService(config, storage, gateway, sender);
    },
    async cleanup() {
      storage.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
