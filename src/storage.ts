import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync, chmodSync, lstatSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { assert } from "./errors.js";
import type { Attachment, Draft, DraftContent } from "./model.js";

export interface Confirmation {
  nonce: string;
  action: string;
  target: string;
  revision: number;
  snapshot_hash: string;
  expires_at: number;
}
export type Submission =
  | Confirmation
  | { unsigned: true; target: string; revision: number };
export interface Outbound {
  draft_id: string;
  revision: number;
  message_id: string;
  fingerprint: string;
  raw_message: Uint8Array;
  state: string;
  smtp_accepted_at: number | null;
  smtp_recipients: string | null;
  sent_location: string | null;
  archive_started_at: number | null;
  created_at: number;
}
export interface StorageLike {
  close(): void;
  transaction<T>(operation: () => T): T;
  audit(
    event: string,
    target: string,
    metadata?: Record<string, unknown>,
  ): void;
  createDraft(content: DraftContent): Draft;
  draft(id: string): Draft;
  drafts(limit?: number): Draft[];
  updateDraft(
    id: string,
    expectedRevision: number,
    content: DraftContent,
  ): Draft;
  remote(id: string, revision: number, remote: unknown): void;
  confirmation(record: Confirmation): void;
  consume(record: Confirmation): void;
  reserve(
    record: Submission,
    raw: Buffer,
    messageID: string,
    fingerprint: string,
    maxPerHour: number,
  ): void;
  outbound(id: string): Outbound | undefined;
  outcome(
    id: string,
    state: "failed" | "uncertain" | "accepted" | "sent",
    sentLocation?: unknown,
    recipients?: unknown,
  ): void;
  claimArchive(id: string, retryAmbiguous: boolean, timeoutMs: number): void;
  registerAttachment(value: Attachment & { sha256: string }): void;
  attachment(id: string): Attachment & { sha256: string };
  attachments(): Attachment[];
  block(address: string, reason: string): void;
  unblock(address: string): void;
  blocks(): { address: string; reason: string }[];
  blocked(address: string): boolean;
  identicalDraft(content: DraftContent, except?: string): boolean;
  recordThread(messageID: string, conversationID: string): void;
}
export class Storage {
  readonly db: DatabaseSync;
  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    try {
      assert(
        !lstatSync(path).isSymbolicLink(),
        "UNSAFE_PATH",
        "Database must not be a symlink.",
      );
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;",
    );
    const version = Number(
      this.db.prepare("PRAGMA user_version").get()?.user_version,
    );
    assert(
      version <= 1,
      "DATABASE_VERSION",
      "Database schema is newer than this application.",
    );
    if (version === 0)
      this.transaction(() => {
        if (
          Number(this.db.prepare("PRAGMA user_version").get()?.user_version) ===
          0
        )
          this.db.exec(
            readFileSync(
              new URL("../../migrations/001_initial.sql", import.meta.url),
              "utf8",
            ),
          );
      });
  }
  close() {
    this.db.close();
  }
  transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  audit(event: string, target: string, metadata: Record<string, unknown> = {}) {
    this.db
      .prepare(
        "INSERT INTO audit_events(event,target,metadata,created_at) VALUES(?,?,?,?)",
      )
      .run(event, target, JSON.stringify(metadata), Date.now());
  }
  recordThread(messageID: string, conversationID: string) {
    this.db
      .prepare(
        "INSERT INTO message_threads VALUES(?,?,?) ON CONFLICT(message_id) DO UPDATE SET conversation_id=excluded.conversation_id,updated_at=excluded.updated_at",
      )
      .run(messageID, conversationID, Date.now());
  }
  createDraft(content: DraftContent): Draft {
    return this.transaction(() => {
      const id = randomUUID(),
        now = Date.now(),
        json = JSON.stringify(content);
      this.db
        .prepare(
          "INSERT INTO drafts(id,revision,content,created_at,updated_at) VALUES(?,1,?,?,?)",
        )
        .run(id, json, now, now);
      this.db
        .prepare("INSERT INTO draft_revisions VALUES(?,1,?,?)")
        .run(id, json, now);
      this.audit("draft_created", id, { revision: 1 });
      return this.draft(id);
    });
  }
  draft(id: string): Draft {
    const row = this.db.prepare("SELECT * FROM drafts WHERE id=?").get(id);
    assert(row, "DRAFT_NOT_FOUND", "Draft does not exist.");
    return {
      id,
      revision: Number(row.revision),
      state: String(row.state),
      content: JSON.parse(String(row.content)),
      ...(row.remote ? { remote: JSON.parse(String(row.remote)) } : {}),
    };
  }
  drafts(limit = 20): Draft[] {
    return this.db
      .prepare("SELECT id FROM drafts ORDER BY updated_at DESC LIMIT ?")
      .all(limit)
      .map((row) => this.draft(String(row.id)));
  }
  updateDraft(
    id: string,
    expectedRevision: number,
    content: DraftContent,
  ): Draft {
    return this.transaction(() => {
      const draft = this.draft(id);
      assert(
        draft.state === "draft",
        "DRAFT_LOCKED",
        "Submitted or uncertain drafts cannot be edited or resent.",
      );
      assert(
        draft.revision === expectedRevision,
        "STALE_REVISION",
        "Draft changed; reload it before editing.",
      );
      const revision = draft.revision + 1,
        json = JSON.stringify(content),
        now = Date.now();
      this.db
        .prepare(
          "UPDATE drafts SET content=?,revision=?,updated_at=? WHERE id=?",
        )
        .run(json, revision, now, id);
      this.db
        .prepare("INSERT INTO draft_revisions VALUES(?,?,?,?)")
        .run(id, revision, json, now);
      this.db.prepare("DELETE FROM send_confirmations WHERE target=?").run(id);
      this.audit("draft_updated", id, { revision });
      return this.draft(id);
    });
  }
  remote(id: string, revision: number, remote: unknown) {
    this.db
      .prepare(
        "UPDATE drafts SET remote=? WHERE id=? AND revision=? AND state='draft'",
      )
      .run(JSON.stringify(remote), id, revision);
  }
  confirmation(record: Confirmation) {
    this.db
      .prepare(
        "INSERT INTO send_confirmations(nonce,action,target,revision,snapshot_hash,expires_at) VALUES(?,?,?,?,?,?)",
      )
      .run(
        record.nonce,
        record.action,
        record.target,
        record.revision,
        record.snapshot_hash,
        record.expires_at,
      );
    this.audit("approval_requested", record.target, {
      action: record.action,
      revision: record.revision,
    });
  }
  consume(record: Confirmation) {
    const result = this.db
      .prepare(
        "UPDATE send_confirmations SET used=1 WHERE nonce=? AND action=? AND target=? AND revision=? AND snapshot_hash=? AND expires_at=? AND used=0 AND expires_at>?",
      )
      .run(
        record.nonce,
        record.action,
        record.target,
        record.revision,
        record.snapshot_hash,
        record.expires_at,
        Date.now(),
      );
    assert(
      result.changes === 1,
      "INVALID_CONFIRMATION",
      "Confirmation is expired, stale, unknown, or already used.",
    );
  }
  reserve(
    record: Submission,
    raw: Buffer,
    messageID: string,
    fingerprint: string,
    maxPerHour: number,
  ): void {
    this.transaction(() => {
      const draft = this.draft(record.target);
      assert(
        draft.state === "draft" && draft.revision === record.revision,
        "DRAFT_LOCKED",
        "Draft is stale or has already been submitted.",
      );
      assert(
        ![...draft.content.to, ...draft.content.cc, ...draft.content.bcc].some(
          (recipient) => this.blocked(recipient),
        ),
        "CONTACT_BLOCKED",
        "A recipient was added to the blocklist before submission.",
      );
      const existing = this.db
        .prepare(
          "SELECT draft_id FROM outbound_messages WHERE fingerprint=? AND state IN ('sending','uncertain','accepted','archiving','sent')",
        )
        .get(fingerprint);
      assert(
        !existing,
        "DUPLICATE_SEND",
        "An identical message was submitted or has an uncertain outcome. Reconcile it before preparing another send.",
      );
      const count = Number(
        this.db
          .prepare(
            "SELECT COUNT(*) AS n FROM outbound_messages WHERE created_at>?",
          )
          .get(Date.now() - 3600000)?.n,
      );
      assert(
        count < maxPerHour,
        "RATE_LIMIT",
        "Hourly send limit reached. Failed and uncertain attempts also count.",
      );
      if ("nonce" in record) this.consume(record);
      else
        this.audit("unsigned_send_reserved", record.target, {
          revision: record.revision,
        });
      this.db
        .prepare(
          "INSERT INTO outbound_messages(draft_id,revision,message_id,fingerprint,raw_message,state,created_at) VALUES(?,?,?,?,?,'sending',?)",
        )
        .run(draft.id, draft.revision, messageID, fingerprint, raw, Date.now());
      this.db
        .prepare("UPDATE drafts SET state='sending',updated_at=? WHERE id=?")
        .run(Date.now(), draft.id);
      for (const recipient of [
        ...draft.content.to,
        ...draft.content.cc,
        ...draft.content.bcc,
      ]) {
        this.db
          .prepare(
            "INSERT INTO outreach_contacts VALUES(?,?,?) ON CONFLICT(recipient) DO UPDATE SET company=excluded.company,updated_at=excluded.updated_at",
          )
          .run(recipient, draft.content.company, Date.now());
        this.db
          .prepare(
            "INSERT INTO outreach_events(recipient,draft_id,event,created_at) VALUES(?,?,'smtp_attempt',?)",
          )
          .run(recipient, draft.id, Date.now());
      }
      this.audit("smtp_started", draft.id, {
        revision: draft.revision,
        message_id: messageID,
      });
    });
  }
  outbound(id: string): Outbound | undefined {
    return this.db
      .prepare("SELECT * FROM outbound_messages WHERE draft_id=?")
      .get(id) as unknown as Outbound | undefined;
  }
  outcome(
    id: string,
    state: "failed" | "uncertain" | "accepted" | "sent",
    sentLocation?: unknown,
    recipients?: unknown,
  ) {
    this.transaction(() => {
      this.db
        .prepare(
          "UPDATE outbound_messages SET state=?,smtp_accepted_at=CASE WHEN ?='accepted' THEN COALESCE(smtp_accepted_at,?) ELSE smtp_accepted_at END,smtp_response_code=CASE WHEN ?='accepted' THEN 250 ELSE smtp_response_code END,smtp_recipients=COALESCE(?,smtp_recipients),sent_location=COALESCE(?,sent_location) WHERE draft_id=?",
        )
        .run(
          state,
          state,
          Date.now(),
          state,
          recipients ? JSON.stringify(recipients) : null,
          sentLocation ? JSON.stringify(sentLocation) : null,
          id,
        );
      this.db
        .prepare("UPDATE drafts SET state=?,updated_at=? WHERE id=?")
        .run(state, Date.now(), id);
      this.audit(`smtp_${state}`, id);
    });
  }
  claimArchive(id: string, retryAmbiguous: boolean, timeoutMs: number) {
    const result = this.db
      .prepare(
        "UPDATE outbound_messages SET state='archiving',archive_started_at=? WHERE draft_id=? AND (state='accepted' OR (state='archiving' AND ?=1 AND archive_started_at<?))",
      )
      .run(Date.now(), id, retryAmbiguous ? 1 : 0, Date.now() - timeoutMs * 2);
    assert(
      result.changes === 1,
      "ARCHIVE_LOCKED",
      "Sent-copy append is in progress or ambiguous. Reconcile after the timeout; an explicit retry_sent_copy is required if it is absent.",
    );
  }
  registerAttachment(value: Attachment & { sha256: string }) {
    this.db
      .prepare("INSERT INTO attachments VALUES(?,?,?,?,?,?)")
      .run(
        value.id,
        value.filename,
        value.content_type,
        value.size,
        value.sha256,
        Date.now(),
      );
    this.audit("attachment_registered", value.id, {
      size: value.size,
      content_type: value.content_type,
    });
  }
  attachment(id: string): Attachment & { sha256: string } {
    const row = this.db.prepare("SELECT * FROM attachments WHERE id=?").get(id);
    assert(
      row,
      "ATTACHMENT_NOT_FOUND",
      "Unknown attachment ID. Register local files with the operator import command.",
    );
    return row as unknown as Attachment & { sha256: string };
  }
  attachments(): Attachment[] {
    return this.db
      .prepare(
        "SELECT id,filename,content_type,size,sha256 FROM attachments ORDER BY created_at DESC LIMIT 200",
      )
      .all() as unknown as Attachment[];
  }
  block(address: string, reason: string) {
    this.db
      .prepare(
        "INSERT INTO blocklist VALUES(?,?,?) ON CONFLICT(address) DO UPDATE SET reason=excluded.reason",
      )
      .run(address.toLowerCase(), reason, Date.now());
    this.audit("contact_blocked", address);
  }
  unblock(address: string) {
    this.db
      .prepare("DELETE FROM blocklist WHERE address=?")
      .run(address.toLowerCase());
    this.audit("operator_unblocked", address);
  }
  blocks(): { address: string; reason: string }[] {
    return this.db
      .prepare("SELECT address,reason FROM blocklist ORDER BY address")
      .all() as unknown as { address: string; reason: string }[];
  }
  blocked(address: string) {
    return (
      this.db
        .prepare("SELECT address FROM blocklist WHERE address IN (?,?)")
        .get(
          address.toLowerCase(),
          `@${address.split("@")[1]?.toLowerCase()}`,
        ) !== undefined
    );
  }
  identicalDraft(content: DraftContent, except?: string): boolean {
    return Boolean(
      this.db
        .prepare("SELECT id FROM drafts WHERE content=? AND id<>? LIMIT 1")
        .get(JSON.stringify(content), except ?? ""),
    );
  }
}
