import { randomUUID } from "node:crypto";
import { assert } from "./errors.js";
import type { EncryptedVault } from "./vault.js";
import type { Attachment, Draft, DraftContent } from "./model.js";
import type { Confirmation, Outbound, Submission } from "./storage.js";

interface State {
  version: 1;
  drafts: Record<string, Draft & { created_at: number; updated_at: number }>;
  revisions: {
    draft_id: string;
    revision: number;
    content: DraftContent;
    created_at: number;
  }[];
  confirmations: Record<string, Confirmation & { used: boolean }>;
  outbound: Record<
    string,
    Omit<Outbound, "raw_message"> & {
      raw_message: string;
      smtp_response_code: number | null;
    }
  >;
  attachments: Record<
    string,
    Attachment & { sha256: string; created_at: number }
  >;
  threads: Record<string, { conversation_id: string; updated_at: number }>;
  contacts: Record<string, { company: string; updated_at: number }>;
  outreach: {
    recipient: string;
    draft_id: string;
    event: string;
    created_at: number;
  }[];
  audit: {
    event: string;
    target: string;
    metadata: Record<string, unknown>;
    created_at: number;
  }[];
  blocklist: Record<string, { reason: string; created_at: number }>;
}
function empty(): State {
  return {
    version: 1,
    drafts: {},
    revisions: [],
    confirmations: {},
    outbound: {},
    attachments: {},
    threads: {},
    contacts: {},
    outreach: [],
    audit: [],
    blocklist: {},
  };
}

/** Encrypted-file replacement for SQLite. All mutations are authenticated and atomically replaced. */
export class FileStorage {
  private current?: State;
  private closed = false;
  constructor(
    readonly vault: EncryptedVault,
    private account: string,
  ) {
    assert(
      /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(account),
      "CONFIG_ERROR",
      "Invalid mailbox storage scope.",
    );
    this.state();
  }
  private state(): State {
    assert(!this.closed, "STORAGE_CLOSED", "Storage is closed.");
    const value =
      this.current ??
      (this.vault.read().mailboxes[this.account] as State | undefined) ??
      empty();
    assert(
      value.version === 1,
      "VAULT_FORMAT",
      "Unsupported mailbox state version.",
    );
    return value;
  }
  close() {
    this.closed = true;
    this.vault.close();
  }
  transaction<T>(operation: () => T): T {
    assert(!this.closed, "STORAGE_CLOSED", "Storage is closed.");
    if (this.current) return operation();
    return this.vault.update((document) => {
      const state =
        (document.mailboxes[this.account] as State | undefined) ?? empty();
      assert(
        state.version === 1,
        "VAULT_FORMAT",
        "Unsupported mailbox state version.",
      );
      this.current = state;
      try {
        const result = operation();
        assert(
          !(result instanceof Promise),
          "ASYNC_TRANSACTION",
          "Storage transactions must be synchronous.",
        );
        document.mailboxes[this.account] = state;
        return result;
      } finally {
        this.current = undefined;
      }
    });
  }
  audit(event: string, target: string, metadata: Record<string, unknown> = {}) {
    this.transaction(() =>
      this.state().audit.push({
        event,
        target,
        metadata: structuredClone(metadata),
        created_at: Date.now(),
      }),
    );
  }
  recordThread(messageID: string, conversationID: string) {
    this.transaction(() => {
      this.state().threads[messageID] = {
        conversation_id: conversationID,
        updated_at: Date.now(),
      };
    });
  }
  createDraft(content: DraftContent): Draft {
    return this.transaction(() => {
      const id = randomUUID(),
        now = Date.now(),
        state = this.state();
      state.drafts[id] = {
        id,
        revision: 1,
        state: "draft",
        content: structuredClone(content),
        created_at: now,
        updated_at: now,
      };
      state.revisions.push({
        draft_id: id,
        revision: 1,
        content: structuredClone(content),
        created_at: now,
      });
      this.audit("draft_created", id, { revision: 1 });
      return this.draft(id);
    });
  }
  draft(id: string): Draft {
    const row = this.state().drafts[id];
    assert(
      row && Object.hasOwn(this.state().drafts, id),
      "DRAFT_NOT_FOUND",
      "Draft does not exist.",
    );
    const { created_at: _created, updated_at: _updated, ...draft } = row;
    return structuredClone(draft);
  }
  drafts(limit = 20): Draft[] {
    return Object.values(this.state().drafts)
      .sort((a, b) => b.updated_at - a.updated_at)
      .slice(0, limit)
      .map((d) => this.draft(d.id));
  }
  updateDraft(
    id: string,
    expectedRevision: number,
    content: DraftContent,
  ): Draft {
    return this.transaction(() => {
      const draft = this.draft(id),
        now = Date.now(),
        state = this.state();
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
      const row = state.drafts[id]!;
      row.content = structuredClone(content);
      row.revision++;
      row.updated_at = now;
      state.revisions.push({
        draft_id: id,
        revision: row.revision,
        content: structuredClone(content),
        created_at: now,
      });
      for (const [nonce, confirmation] of Object.entries(state.confirmations))
        if (confirmation.target === id) delete state.confirmations[nonce];
      this.audit("draft_updated", id, { revision: row.revision });
      return this.draft(id);
    });
  }
  remote(id: string, revision: number, remote: unknown) {
    this.transaction(() => {
      const draft = this.state().drafts[id];
      if (draft?.revision === revision && draft.state === "draft")
        draft.remote = structuredClone(remote) as Draft["remote"];
    });
  }
  confirmation(record: Confirmation) {
    this.transaction(() => {
      assert(
        !Object.hasOwn(this.state().confirmations, record.nonce),
        "INVALID_CONFIRMATION",
        "Confirmation already exists.",
      );
      this.state().confirmations[record.nonce] = { ...record, used: false };
      this.audit("approval_requested", record.target, {
        action: record.action,
        revision: record.revision,
      });
    });
  }
  consume(record: Confirmation) {
    this.transaction(() => {
      const saved = this.state().confirmations[record.nonce];
      assert(
        saved &&
          !saved.used &&
          saved.expires_at > Date.now() &&
          (
            [
              "nonce",
              "action",
              "target",
              "revision",
              "snapshot_hash",
              "expires_at",
            ] as const
          ).every((key) => saved[key] === record[key]),
        "INVALID_CONFIRMATION",
        "Confirmation is expired, stale, unknown, or already used.",
      );
      saved.used = true;
    });
  }
  reserve(
    record: Submission,
    raw: Buffer,
    messageID: string,
    fingerprint: string,
    maxPerHour: number,
  ): void {
    this.transaction(() => {
      const draft = this.draft(record.target),
        state = this.state(),
        recipients = [
          ...draft.content.to,
          ...draft.content.cc,
          ...draft.content.bcc,
        ];
      assert(
        draft.state === "draft" && draft.revision === record.revision,
        "DRAFT_LOCKED",
        "Draft is stale or has already been submitted.",
      );
      assert(
        !recipients.some((recipient) => this.blocked(recipient)),
        "CONTACT_BLOCKED",
        "A recipient was added to the blocklist before submission.",
      );
      const outbound = Object.values(state.outbound);
      assert(
        !outbound.some(
          (o) =>
            o.fingerprint === fingerprint &&
            ["sending", "uncertain", "accepted", "archiving", "sent"].includes(
              o.state,
            ),
        ),
        "DUPLICATE_SEND",
        "An identical message was submitted or has an uncertain outcome. Reconcile it before preparing another send.",
      );
      assert(
        outbound.filter((o) => o.created_at > Date.now() - 3600000).length <
          maxPerHour,
        "RATE_LIMIT",
        "Hourly send limit reached. Failed and uncertain attempts also count.",
      );
      if ("nonce" in record) this.consume(record);
      else
        this.audit("unsigned_send_reserved", record.target, {
          revision: record.revision,
        });
      const now = Date.now();
      state.outbound[draft.id] = {
        draft_id: draft.id,
        revision: draft.revision,
        message_id: messageID,
        fingerprint,
        raw_message: raw.toString("base64"),
        state: "sending",
        smtp_accepted_at: null,
        smtp_response_code: null,
        smtp_recipients: null,
        sent_location: null,
        archive_started_at: null,
        created_at: now,
      };
      state.drafts[draft.id]!.state = "sending";
      state.drafts[draft.id]!.updated_at = now;
      for (const recipient of recipients) {
        state.contacts[recipient] = {
          company: draft.content.company,
          updated_at: now,
        };
        state.outreach.push({
          recipient,
          draft_id: draft.id,
          event: "smtp_attempt",
          created_at: now,
        });
      }
      this.audit("smtp_started", draft.id, {
        revision: draft.revision,
        message_id: messageID,
      });
    });
  }
  outbound(id: string): Outbound | undefined {
    const value = this.state().outbound[id];
    return value
      ? {
          ...structuredClone(value),
          raw_message: Buffer.from(value.raw_message, "base64"),
        }
      : undefined;
  }
  outcome(
    id: string,
    status: "failed" | "uncertain" | "accepted" | "sent",
    sentLocation?: unknown,
    recipients?: unknown,
  ) {
    this.transaction(() => {
      const state = this.state(),
        outbound = state.outbound[id],
        draft = state.drafts[id];
      assert(
        outbound && draft,
        "DRAFT_NOT_FOUND",
        "Submission does not exist.",
      );
      outbound.state = status;
      if (status === "accepted") {
        outbound.smtp_accepted_at ??= Date.now();
        outbound.smtp_response_code = 250;
      }
      if (recipients) outbound.smtp_recipients = JSON.stringify(recipients);
      if (sentLocation) outbound.sent_location = JSON.stringify(sentLocation);
      draft.state = status;
      draft.updated_at = Date.now();
      this.audit(`smtp_${status}`, id);
    });
  }
  claimArchive(id: string, retryAmbiguous: boolean, timeoutMs: number) {
    this.transaction(() => {
      const outbound = this.state().outbound[id];
      assert(
        outbound &&
          (outbound.state === "accepted" ||
            (outbound.state === "archiving" &&
              retryAmbiguous &&
              outbound.archive_started_at !== null &&
              outbound.archive_started_at < Date.now() - timeoutMs * 2)),
        "ARCHIVE_LOCKED",
        "Sent-copy append is in progress or ambiguous. Reconcile after the timeout; an explicit retry_sent_copy is required if it is absent.",
      );
      outbound.state = "archiving";
      outbound.archive_started_at = Date.now();
    });
  }
  registerAttachment(value: Attachment & { sha256: string }) {
    this.transaction(() => {
      assert(
        !this.state().attachments[value.id],
        "INVALID_ATTACHMENT_ID",
        "Attachment already exists.",
      );
      this.state().attachments[value.id] = { ...value, created_at: Date.now() };
      this.audit("attachment_registered", value.id, {
        size: value.size,
        content_type: value.content_type,
      });
    });
  }
  attachment(id: string): Attachment & { sha256: string } {
    const row = this.state().attachments[id];
    assert(
      row && Object.hasOwn(this.state().attachments, id),
      "ATTACHMENT_NOT_FOUND",
      "Unknown attachment ID. Register local files with the operator import command.",
    );
    const { created_at: _created, ...value } = row;
    return structuredClone(value);
  }
  attachments(): Attachment[] {
    return Object.values(this.state().attachments)
      .sort((a, b) => b.created_at - a.created_at)
      .slice(0, 200)
      .map((a) => this.attachment(a.id));
  }
  block(address: string, reason: string) {
    this.transaction(() => {
      const key = address.toLowerCase();
      this.state().blocklist[key] = {
        reason,
        created_at: this.state().blocklist[key]?.created_at ?? Date.now(),
      };
      this.audit("contact_blocked", address);
    });
  }
  unblock(address: string) {
    this.transaction(() => {
      delete this.state().blocklist[address.toLowerCase()];
      this.audit("operator_unblocked", address);
    });
  }
  blocks(): { address: string; reason: string }[] {
    return Object.entries(this.state().blocklist)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([address, value]) => ({ address, reason: value.reason }));
  }
  blocked(address: string) {
    const entries = this.state().blocklist;
    return (
      Object.hasOwn(entries, address.toLowerCase()) ||
      Object.hasOwn(entries, `@${address.split("@")[1]?.toLowerCase()}`)
    );
  }
  identicalDraft(content: DraftContent, except?: string): boolean {
    const json = JSON.stringify(content);
    return Object.values(this.state().drafts).some(
      (draft) => draft.id !== except && JSON.stringify(draft.content) === json,
    );
  }
}
