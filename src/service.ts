import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Config } from "./config.js";
import type {
  Draft,
  DraftContent,
  Email,
  History,
  Query,
  Safety,
  SearchResult,
} from "./model.js";
import type { StorageLike } from "./storage.js";
import { Approvals, hash, trustNotice, type Review } from "./approval.js";
import { Attachments } from "./attachments.js";
import {
  type MailGateway,
  type Sender,
  type SMTPResult,
  buildRaw,
} from "./mail.js";
import { threadFor, normalizeSubject } from "./threads.js";
import { sanitizeDraftHTML, draftText, htmlText } from "./html.js";
import { AppError, assert, publicError } from "./errors.js";

export function address(value: string): string {
  assert(
    value.length <= 254 &&
      /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/i.test(
        value,
      ),
    "INVALID_ADDRESS",
    "Recipients must be valid bare email addresses. Display names, control characters, and guessed addresses need explicit correction or disclosure.",
  );
  return value.toLowerCase();
}
function header(value: string, maximum: number): string {
  assert(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject ASCII control bytes in mail metadata.
    value.length <= maximum && !/[\r\n\x00-\x1f\x7f]/.test(value),
    "INVALID_HEADER",
    "Header contains invalid characters or exceeds its length limit.",
  );
  return value;
}
function messageID(value: string): string {
  assert(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject ASCII control bytes in mail metadata.
    !value || /^<[^<>\s\x00-\x1f]+@[^<>\s\x00-\x1f]+>$/.test(value),
    "INVALID_MESSAGE_ID",
    "Use the original Message-ID including angle brackets.",
  );
  return header(value, 998);
}
export function normalizeDraft(
  input: Partial<DraftContent>,
  config: Config,
): DraftContent {
  const to = (input.to ?? []).map(address),
    cc = (input.cc ?? []).map(address),
    bcc = (input.bcc ?? []).map(address);
  const all = [...to, ...cc, ...bcc];
  assert(
    all.length > 0 && all.length <= config.maxRecipients,
    "RECIPIENT_LIMIT",
    `Provide between 1 and ${config.maxRecipients} recipients.`,
  );
  assert(
    new Set(all).size === all.length,
    "DUPLICATE_RECIPIENT",
    "A recipient occurs more than once across To, Cc, and Bcc. Remove the duplicate.",
  );
  const html = sanitizeDraftHTML(input.html_body ?? ""),
    text = input.text_body || draftText(html);
  assert(
    text.length <= config.maxBodyChars &&
      html.length <= config.maxBodyChars &&
      Buffer.byteLength(text) + Buffer.byteLength(html) <=
        config.maxMessageBytes / 3,
    "MESSAGE_TOO_LARGE",
    "Body exceeds the configured message limit.",
  );
  const attachments = input.attachments ?? [];
  assert(
    attachments.length <= config.maxAttachments &&
      new Set(attachments).size === attachments.length,
    "INVALID_ATTACHMENTS",
    `At most ${config.maxAttachments} distinct registered attachments are allowed.`,
  );
  const references = (input.references ?? []).map(messageID);
  assert(
    references.length <= 100,
    "INVALID_MESSAGE_ID",
    "Thread contains too many References.",
  );
  return {
    to,
    cc,
    bcc,
    subject: header(input.subject ?? "", 500),
    text_body: text,
    html_body: html,
    attachments,
    in_reply_to: messageID(input.in_reply_to ?? ""),
    references,
    company: header(input.company ?? "", 200),
    recipient_uncertainty: header(input.recipient_uncertainty ?? "", 1000),
  };
}
function mailKey(message: Email) {
  return `${message.folder}:${message.uid_validity}:${message.uid}`;
}
export function sentCopy(raw: Buffer, bcc: string[]) {
  return bcc.length
    ? Buffer.concat([Buffer.from(`Bcc: ${bcc.join(", ")}\r\n`), raw])
    : raw;
}
export class MailService {
  readonly approvals: Approvals;
  readonly attachments: Attachments;
  constructor(
    readonly config: Config,
    readonly storage: StorageLike,
    readonly gateway: MailGateway,
    readonly sender: Sender,
    readonly grants: Readonly<{ send: boolean; remove: boolean }> = {
      send: false,
      remove: false,
    },
  ) {
    address(config.from.address);
    header(config.from.name, 200);
    config.aliases.forEach(address);
    this.approvals = new Approvals(
      storage,
      config.publicKey,
      config.confirmationSeconds,
    );
    this.attachments = new Attachments(storage, config);
  }
  private ownAddresses() {
    return new Set(
      [this.config.from.address, ...this.config.aliases].map((item) =>
        item.toLowerCase(),
      ),
    );
  }
  private outgoing(message: Email) {
    const own = this.ownAddresses();
    return !message.is_draft && message.from.some((from) => own.has(from));
  }
  async listEmails(query: Query, signal?: AbortSignal) {
    const limit = query.limit ?? this.config.pageSize;
    assert(
      Number.isSafeInteger(limit) &&
        limit > 0 &&
        limit <= this.config.maxPageSize &&
        (query.text?.length ?? 0) <= this.config.maxSearchChars,
      "INVALID_INPUT",
      "Query exceeds configured limits.",
    );
    return {
      ...(await this.gateway.search({ ...query, limit }, signal)),
      trust_notice: trustNotice,
    };
  }
  async readEmail(
    folder: string,
    uid: number,
    uidValidity?: string,
    includeAttachments = true,
    signal?: AbortSignal,
  ) {
    const message = await this.gateway.read(folder, uid, uidValidity, signal);
    if (!includeAttachments) delete message.attachments;
    return { ...message, trust_notice: trustNotice };
  }
  private async index(signal?: AbortSignal): Promise<SearchResult> {
    return this.gateway.call<SearchResult>(
      "index",
      { limit: this.config.maxScan },
      signal,
    );
  }
  async getThread(
    folder: string,
    uid: number,
    uidValidity?: string,
    signal?: AbortSignal,
  ) {
    const seed = await this.gateway.read(folder, uid, uidValidity, signal),
      index = await this.index(signal);
    const thread = threadFor(
      index.messages.filter((message) => !message.is_draft),
      seed,
    );
    const messages: Email[] = [];
    for (const entry of thread.messages) {
      try {
        messages.push({
          ...(await this.gateway.read(
            entry.folder,
            entry.uid,
            entry.uid_validity,
            signal,
          )),
          locations: entry.locations,
        });
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== "EMAIL_NOT_FOUND")
          throw error;
        index.complete = false;
      }
    }
    for (const entry of messages)
      if (entry.message_id)
        this.storage.recordThread(entry.message_id, thread.conversation_id);
    return {
      conversation_id: thread.conversation_id,
      inferred_links: thread.inferred,
      messages,
      complete: index.complete,
      trust_notice: trustNotice,
    };
  }
  private histories(
    messages: Email[],
    company = "",
    recipientFilter = "",
  ): History[] {
    const done = new Set<string>(),
      history: History[] = [];
    for (const seed of messages.filter((message) => this.outgoing(message))) {
      if (done.has(mailKey(seed))) continue;
      const thread = threadFor(
        messages.filter((message) => !message.is_draft),
        seed,
      );
      for (const message of thread.messages) done.add(mailKey(message));
      const sent = thread.messages.filter((message) => this.outgoing(message));
      const incoming = thread.messages.filter(
        (message) => !this.outgoing(message),
      );
      const recipients = new Set(
        sent
          .flatMap((message) => [
            ...message.to,
            ...message.cc,
            ...(message.bcc ?? []),
          ])
          .filter((recipient) => !this.ownAddresses().has(recipient)),
      );
      if (recipientFilter && !recipients.has(recipientFilter)) continue;
      for (const recipient of recipients) {
        if (recipientFilter && recipient !== recipientFilter) continue;
        history.push({
          company: company || recipient.split("@")[1] || "",
          recipient,
          initial_contact: sent[0]?.date ?? null,
          last_message: thread.messages.at(-1)?.date ?? null,
          reply_status: incoming.some(
            (message) =>
              message.from.includes(recipient) ||
              message.from.some(
                (from) => from.split("@")[1] === recipient.split("@")[1],
              ),
          )
            ? "replied"
            : "awaiting_reply",
          subject: seed.subject,
          conversation_id: thread.conversation_id,
          message_ids: thread.messages
            .map((message) => message.message_id)
            .filter(Boolean),
        });
      }
    }
    return history.sort(
      (a, b) =>
        a.recipient.localeCompare(b.recipient) ||
        (a.initial_contact ?? "").localeCompare(b.initial_contact ?? ""),
    );
  }
  async outreachHistory(
    company?: string,
    emailAddress?: string,
    unansweredOnly = false,
    signal?: AbortSignal,
  ) {
    const index = await this.index(signal);
    let messages = index.messages;
    if (company) {
      const associated = await this.gateway.search(
        { text: company, limit: this.config.maxScan },
        signal,
      );
      const ids = new Set(
        associated.messages
          .map((message) => message.message_id)
          .filter(Boolean),
      );
      const keys = new Set(associated.messages.map(mailKey));
      const expanded = new Map<string, Email>();
      for (const seed of messages.filter(
        (message) => ids.has(message.message_id) || keys.has(mailKey(message)),
      ))
        for (const entry of threadFor(messages, seed).messages)
          expanded.set(mailKey(entry), entry);
      messages = [...expanded.values()];
      index.complete &&= associated.complete;
    }
    let history = this.histories(
      messages,
      company,
      emailAddress ? address(emailAddress) : "",
    );
    if (unansweredOnly)
      history = history.filter(
        (entry) => entry.reply_status === "awaiting_reply",
      );
    return {
      history,
      complete: index.complete,
      note: "Reply status is inferred from accessible headers and addresses. A missing reply is not proof that no reply exists.",
      trust_notice: trustNotice,
    };
  }
  async safety(
    content: DraftContent,
    draftID?: string,
    signal?: AbortSignal,
  ): Promise<Safety> {
    const collected = new Map<string, Email>();
    let complete = true;
    const recipients = [...content.to, ...content.cc, ...content.bcc];
    for (const recipient of recipients) {
      for (const filter of [
        { to: recipient },
        { from: recipient.split("@")[1]! },
      ]) {
        const result = await this.gateway.search(
          { ...filter, limit: this.config.maxScan },
          signal,
        );
        complete &&= result.complete;
        for (const message of result.messages)
          if (!message.is_draft) collected.set(mailKey(message), message);
      }
    }
    const messages = [...collected.values()];
    for (const message of messages)
      if (!this.outgoing(message) && message.opt_out_detected) {
        for (const sender of message.from)
          if (recipients.includes(sender))
            this.storage.block(
              sender,
              "Possible opt-out found in mailbox content; operator review required to remove.",
            );
      }
    const history = recipients.flatMap((recipient) =>
      this.histories(messages, content.company, recipient),
    );
    const warnings: string[] = [];
    if (!complete)
      warnings.push(
        "Mailbox scan is incomplete. Sending is blocked until the safety search can complete.",
      );
    if (history.length)
      warnings.push(
        "Previous outreach exists for one or more recipients. Inspect the conversations before sending.",
      );
    if (history.some((entry) => entry.reply_status === "replied"))
      warnings.push(
        "An existing conversation has replies and may be an active negotiation.",
      );
    if (messages.some((message) => !this.outgoing(message)))
      warnings.push(
        "Incoming correspondence exists from a recipient's company. Inspect it for negotiations, including messages with incomplete thread headers.",
      );
    if (
      messages.some(
        (message) =>
          this.outgoing(message) &&
          normalizeSubject(message.subject) ===
            normalizeSubject(content.subject),
      )
    )
      warnings.push(
        "A previous proposal has the same normalized subject and may be identical or similar.",
      );
    if (content.recipient_uncertainty)
      warnings.push(`Recipient uncertainty: ${content.recipient_uncertainty}`);
    const identical = this.storage.identicalDraft(content, draftID);
    if (identical) warnings.push("An identical local draft already exists.");
    const blocked = recipients.filter((recipient) =>
      this.storage.blocked(recipient),
    );
    if (blocked.length)
      warnings.push(
        "One or more recipients are on the do-not-contact blocklist. Sending is blocked.",
      );
    return {
      complete,
      warnings,
      history,
      identical_local_draft: identical,
      blocked,
    };
  }
  async createDraft(input: Partial<DraftContent>, signal?: AbortSignal) {
    const content = normalizeDraft(input, this.config);
    for (const id of content.attachments) await this.attachments.read(id, true);
    const safety = await this.safety(content, undefined, signal);
    assert(
      safety.blocked.length === 0,
      "CONTACT_BLOCKED",
      "Recipient is on the blocklist or has requested no further contact.",
    );
    const draft = this.storage.createDraft(content);
    return {
      draft_id: draft.id,
      revision: draft.revision,
      safety,
      sync: await this.syncDraft(draft, signal),
    };
  }
  async updateDraft(
    id: string,
    revision: number,
    changes: Partial<DraftContent>,
    signal?: AbortSignal,
  ) {
    const original = this.storage.draft(id);
    const content = normalizeDraft(
      { ...original.content, ...changes },
      this.config,
    );
    for (const attachment of content.attachments)
      await this.attachments.read(attachment, true);
    const safety = await this.safety(content, id, signal);
    assert(!safety.blocked.length, "CONTACT_BLOCKED", "Recipient is blocked.");
    const draft = this.storage.updateDraft(id, revision, content);
    return {
      draft_id: id,
      revision: draft.revision,
      safety,
      sync: await this.syncDraft(draft, signal),
    };
  }
  private async syncDraft(draft: Draft, signal?: AbortSignal) {
    try {
      const raw = await buildRaw(
        this.config,
        draft.content,
        this.attachments,
        `<draft-${draft.id}-${draft.revision}@${this.config.from.address.split("@")[1]}>`,
      );
      const remote = await this.gateway.call<{
        folder: string;
        uid: number;
        uid_validity: string;
      }>(
        "append",
        {
          kind: "drafts",
          raw: sentCopy(raw, draft.content.bcc).toString("base64"),
        },
        signal,
      );
      this.storage.remote(draft.id, draft.revision, remote);
      if (draft.remote?.uid && draft.remote.uid_validity) {
        try {
          const previous = draft.remote;
          assert(
            remote.uid > 0 &&
              remote.folder === previous.folder &&
              remote.uid_validity === previous.uid_validity &&
              remote.uid !== previous.uid,
            "UNVERIFIED_APPEND",
            "Cannot verify the replacement UID.",
          );
          const result = await this.gateway.call<{
            retired: boolean;
            pending_expunge: boolean;
          }>("retire_draft", previous, signal);
          assert(
            result.retired && !result.pending_expunge,
            "PENDING_EXPUNGE",
            "Previous draft is marked for removal.",
          );
        } catch (error) {
          const code = publicError(error).code;
          this.storage.audit("old_remote_draft_cleanup_pending", draft.id, {
            code,
          });
          return {
            synchronized: false,
            remote,
            appended: true,
            cleanup_pending: true,
            code,
            note: "The edited draft was saved. Previous copy cleanup is unconfirmed. Do not retry APPEND.",
          };
        }
      }
      return { synchronized: true, remote };
    } catch (error) {
      this.storage.audit("draft_sync_failed", draft.id, {
        code: publicError(error).code,
      });
      return {
        synchronized: false,
        error: publicError(error),
        note: "The SQLite draft is saved. Draft APPEND is never automatically retried after an ambiguous result.",
      };
    }
  }
  private async snapshot(
    id: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const draft = this.storage.draft(id);
    assert(
      draft.state === "draft",
      "DRAFT_LOCKED",
      "Draft is already submitted, failed, or uncertain; it cannot be sent again.",
    );
    const content = draft.content;
    assert(
      content.text_body.length <= this.config.maxBodyChars &&
        content.html_body.length <= this.config.maxBodyChars,
      "MESSAGE_TOO_LARGE",
      "Draft exceeds the current body limit.",
    );
    assert(
      content.to.length + content.cc.length + content.bcc.length <=
        this.config.maxRecipients,
      "RECIPIENT_LIMIT",
      "Draft exceeds the current recipient limit.",
    );
    assert(
      draft.content.attachments.length <= this.config.maxAttachments,
      "INVALID_ATTACHMENTS",
      "The draft exceeds the current attachment count limit.",
    );
    const attachments = await Promise.all(
      draft.content.attachments.map(
        async (id) => (await this.attachments.read(id, true)).metadata,
      ),
    );
    const safety = await this.safety(draft.content, id, signal);
    assert(
      safety.complete,
      "INCOMPLETE_SAFETY_CHECK",
      "Mailbox scan is incomplete; sending requires a complete preflight search.",
    );
    assert(
      !safety.blocked.length,
      "CONTACT_BLOCKED",
      "A recipient has opted out or is blocked.",
    );
    return {
      draft_id: draft.id,
      revision: draft.revision,
      from: this.config.from,
      smtp_authenticated_account: this.config.smtp.username,
      recipients: {
        to: draft.content.to,
        cc: draft.content.cc,
        bcc: draft.content.bcc,
      },
      subject: draft.content.subject,
      text_body: draft.content.text_body,
      html_body: draft.content.html_body,
      attachments,
      in_reply_to: draft.content.in_reply_to,
      references: draft.content.references,
      company: draft.content.company,
      recipient_uncertainty: draft.content.recipient_uncertainty,
      safety,
    };
  }
  async requestSend(id: string, signal?: AbortSignal) {
    const snapshot = await this.snapshot(id, signal);
    return this.saveReview(
      this.approvals.request("send", id, Number(snapshot.revision), snapshot),
    );
  }
  private async saveReview(review: Review) {
    const directory = join(dirname(this.config.databasePath), "reviews");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, `${review.approval.nonce}.review.json`);
    await writeFile(path, JSON.stringify(review, null, 2), {
      flag: "wx",
      mode: 0o600,
    });
    return {
      review,
      review_file: path,
      next_step:
        "The human reviewer must inspect this entire review on a separate account or host and sign it. Provide the resulting short-lived token to send_draft or delete_email. There is no MCP approval tool.",
    };
  }
  async sendDraft(
    id: string,
    token: string | undefined,
    signal?: AbortSignal,
    expectedRevision?: number,
  ) {
    if (token === undefined) {
      assert(
        this.grants.send,
        "APPROVAL_REQUIRED",
        "A signed send token is required.",
      );
      assert(
        expectedRevision !== undefined &&
          this.storage.draft(id).revision === expectedRevision,
        "STALE_REVISION",
        "Unsigned submission requires the current expected_revision.",
      );
    }
    const snapshot = await this.snapshot(id, signal);
    const confirmation =
      token === undefined
        ? { unsigned: true as const, target: id, revision: expectedRevision! }
        : this.approvals.verify(
            token,
            "send",
            id,
            Number(snapshot.revision),
            snapshot,
          );
    const draft = this.storage.draft(id);
    assert(
      draft.revision === confirmation.revision &&
        snapshot.revision === confirmation.revision,
      "STALE_REVISION",
      "Draft changed during preflight.",
    );
    const messageID = `<${randomUUID()}@${this.config.from.address.split("@")[1]}>`;
    const raw = await buildRaw(
      this.config,
      draft.content,
      this.attachments,
      messageID,
    );
    const fingerprint = hash({
      from: this.config.from.address,
      to: [...draft.content.to].sort(),
      cc: [...draft.content.cc].sort(),
      bcc: [...draft.content.bcc].sort(),
      subject: draft.content.subject,
      text: draft.content.text_body,
      html: draft.content.html_body,
      attachments: (
        snapshot.attachments as {
          filename: string;
          content_type: string;
          sha256: string;
        }[]
      ).map((item) => ({
        filename: item.filename,
        content_type: item.content_type,
        sha256: item.sha256,
      })),
      in_reply_to: draft.content.in_reply_to,
      references: draft.content.references,
    });
    this.storage.reserve(
      confirmation,
      raw,
      messageID,
      fingerprint,
      this.config.maxEmailsPerHour,
    );
    let recipients: SMTPResult;
    try {
      recipients = await this.sender.send(
        raw,
        [...draft.content.to, ...draft.content.cc, ...draft.content.bcc],
        signal,
      );
    } catch (error) {
      const responseCode = Number(
        (error as { responseCode?: number })?.responseCode,
      );
      const definitive = responseCode >= 400 && responseCode < 600;
      this.storage.outcome(id, definitive ? "failed" : "uncertain");
      throw new AppError(
        definitive ? "SMTP_REJECTED" : "UNCERTAIN_DELIVERY",
        definitive
          ? "SMTP rejected the submission. This draft remains locked; no automatic retry will occur."
          : "SMTP outcome is uncertain. Do not resend. Reconcile the saved Message-ID with Sent and the Mailu logs.",
      );
    }
    this.storage.outcome(id, "accepted", undefined, recipients);
    let archive: object;
    try {
      archive = await this.archive(id, false, signal);
    } catch (error) {
      archive = {
        sent_copy_saved: false,
        error: publicError(error),
        next_step:
          "Use reconcile_send. SMTP was accepted; never submit this draft again.",
      };
    }
    if (draft.remote?.uid && draft.remote.uid_validity) {
      try {
        await this.gateway.call("retire_draft", draft.remote, signal);
      } catch {
        this.storage.audit("remote_draft_cleanup_pending", id);
      }
    }
    return {
      draft_id: id,
      message_id: messageID,
      smtp_accepted: true,
      ...recipients,
      archive,
      note: "SMTP acceptance does not guarantee inbox delivery.",
    };
  }
  private async archive(
    id: string,
    retryAmbiguous: boolean,
    signal?: AbortSignal,
  ) {
    const outbound = this.storage.outbound(id);
    assert(
      outbound?.smtp_accepted_at,
      "UNCONFIRMED_SMTP",
      "A Sent copy cannot be fabricated when SMTP acceptance is uncertain.",
    );
    this.storage.claimArchive(id, retryAmbiguous, this.config.timeoutMs);
    const draft = this.storage.draft(id);
    const remote = await this.gateway.call(
      "append",
      {
        kind: "sent",
        raw: sentCopy(
          Buffer.from(outbound.raw_message),
          draft.content.bcc,
        ).toString("base64"),
      },
      signal,
    );
    this.storage.outcome(id, "sent", remote);
    return { sent_copy_saved: true, remote };
  }
  async reconcile(id: string, retrySentCopy = false, signal?: AbortSignal) {
    const outbound = this.storage.outbound(id);
    assert(
      outbound,
      "OUTBOUND_NOT_FOUND",
      "Draft has no SMTP attempt to reconcile.",
    );
    if (outbound.state === "sent")
      return {
        state: "sent",
        message_id: outbound.message_id,
        sent_location: outbound.sent_location
          ? JSON.parse(outbound.sent_location)
          : null,
        smtp_acceptance_confirmed: Boolean(outbound.smtp_accepted_at),
      };
    const sent = await this.gateway.call<{ folder: string }>(
      "special",
      { kind: "sent" },
      signal,
    );
    const found = await this.gateway.search(
      {
        folder: sent.folder,
        message_id: outbound.message_id,
        limit: this.config.maxScan,
      },
      signal,
    );
    assert(
      found.complete,
      "INCOMPLETE_RECONCILIATION",
      "Sent search did not complete. No SMTP retry is permitted.",
    );
    if (found.messages.length) {
      const remote = found.messages.map((message) => ({
        folder: message.folder,
        uid: message.uid,
        uid_validity: message.uid_validity,
      }));
      this.storage.outcome(id, "sent", remote);
      this.storage.audit("reconciled_from_sent", id, {
        smtp_acceptance_confirmed: Boolean(outbound.smtp_accepted_at),
      });
      return {
        state: "sent",
        message_id: outbound.message_id,
        remote,
        smtp_acceptance_confirmed: Boolean(outbound.smtp_accepted_at),
        note: "Sent-folder evidence is recorded separately from a confirmed SMTP response.",
      };
    }
    // A crash can leave the durable attempt in `sending` before the SMTP
    // promise reports a result. Once reconciliation has completed a Sent
    // search without evidence, make that ambiguity explicit in SQLite. This
    // keeps restart recovery idempotent and prevents any caller from treating
    // the old `sending` row as permission to retry SMTP.
    if (outbound.state === "sending") this.storage.outcome(id, "uncertain");
    if (outbound.smtp_accepted_at && retrySentCopy)
      return { smtp_accepted: true, ...(await this.archive(id, true, signal)) };
    return {
      state: outbound.smtp_accepted_at
        ? "accepted_sent_copy_pending"
        : "uncertain",
      message_id: outbound.message_id,
      smtp_acceptance_confirmed: Boolean(outbound.smtp_accepted_at),
      note: outbound.smtp_accepted_at
        ? "No matching Sent copy. An explicit retry_sent_copy may append only the saved MIME; it will never call SMTP."
        : "No Sent evidence does not prove SMTP rejection. Check Mailu logs with the saved Message-ID. This draft cannot be resent.",
    };
  }
  async reply(
    folder: string,
    uid: number,
    text: string,
    uidValidity?: string,
    replyAll = false,
    signal?: AbortSignal,
  ) {
    const original = await this.gateway.read(folder, uid, uidValidity, signal),
      own = this.ownAddresses();
    const target = this.outgoing(original)
      ? original.to
      : original.reply_to.length
        ? original.reply_to
        : original.from;
    const to = [...new Set(target.filter((recipient) => !own.has(recipient)))];
    const cc = replyAll
      ? [
          ...new Set(
            [...original.to, ...original.cc].filter(
              (recipient) => !own.has(recipient) && !to.includes(recipient),
            ),
          ),
        ]
      : [];
    return this.createDraft(
      {
        to,
        cc,
        subject: /^re\s*:/i.test(original.subject)
          ? original.subject
          : `Re: ${original.subject}`,
        text_body: text,
        in_reply_to: original.message_id,
        references: [
          ...new Set([
            ...original.references,
            ...(original.message_id ? [original.message_id] : []),
          ]),
        ].slice(-100),
      },
      signal,
    );
  }
  async forward(
    folder: string,
    uid: number,
    to: string[],
    intro: string,
    attachmentIDs: string[],
    uidValidity?: string,
    signal?: AbortSignal,
  ) {
    const original = await this.gateway.read(folder, uid, uidValidity, signal);
    const registered: string[] = [];
    for (const attachmentID of attachmentIDs) {
      const downloaded = await this.download(
        folder,
        uid,
        attachmentID,
        original.uid_validity,
        signal,
      );
      registered.push(downloaded.id);
    }
    const context = `From: ${original.from.join(", ")}\nTo: ${original.to.join(", ")}\nDate: ${original.date ?? "unknown"}\nSubject: ${original.subject}\n\n${original.text_body ?? htmlText(original.html_body ?? "")}`;
    return this.createDraft(
      {
        to,
        subject: `Fwd: ${original.subject}`,
        text_body: `${intro}${intro ? "\n\n" : ""}---------- Forwarded message ----------\n${context}`,
        attachments: registered,
      },
      signal,
    );
  }
  async download(
    folder: string,
    uid: number,
    attachmentID: string,
    uidValidity?: string,
    signal?: AbortSignal,
  ) {
    const result = await this.gateway.call<{
      metadata: { filename: string; content_type: string };
      data: string;
    }>(
      "download",
      { folder, uid, attachment_id: attachmentID, uid_validity: uidValidity },
      signal,
    );
    return this.attachments.register(
      Buffer.from(result.data, "base64"),
      result.metadata.filename,
      result.metadata.content_type,
    );
  }
  async moveEmail(
    folder: string,
    uid: number,
    uidValidity: string,
    destination: string,
    signal?: AbortSignal,
  ) {
    const trash = await this.gateway.call<{ folder: string }>(
      "special",
      { kind: "trash" },
      signal,
    );
    const dest = destination.toLowerCase(),
      reserved = trash.folder.toLowerCase();
    assert(
      dest !== reserved &&
        !dest.startsWith(reserved + "/") &&
        !dest.startsWith(reserved + "."),
      "APPROVAL_REQUIRED",
      "Moving to Trash requires request_delete_confirmation and delete_email with a human-signed Trash approval.",
    );
    return this.gateway.call(
      "move",
      { folder, uid, uid_validity: uidValidity, destination },
      signal,
    );
  }
  private checkDeletion(permanent: boolean) {
    const mode = this.config.deleteMode;
    assert(
      mode === "full" || (mode === "trash" && !permanent),
      "DELETE_FORBIDDEN",
      "This mailbox does not allow the requested deletion.",
    );
  }
  private async deletionSnapshot(
    folder: string,
    uid: number,
    uidValidity: string,
    permanent: boolean,
    signal?: AbortSignal,
  ) {
    this.checkDeletion(permanent);
    const email = await this.gateway.read(folder, uid, uidValidity, signal);
    const destination = permanent
      ? null
      : (
          await this.gateway.call<{ folder: string }>(
            "special",
            { kind: "trash" },
            signal,
          )
        ).folder;
    return {
      folder,
      uid,
      mailbox: {
        profile: this.config.profileName ?? null,
        scope: this.config.mailboxScope,
        host: this.config.imap.host,
        port: this.config.imap.port,
        username: this.config.imap.username,
      },
      uid_validity: email.uid_validity,
      raw_sha256: email.raw_sha256,
      subject: email.subject,
      from: email.from,
      to: email.to,
      date: email.date,
      permanent,
      destination,
    };
  }
  async requestDelete(
    folder: string,
    uid: number,
    uidValidity: string,
    permanent: boolean,
    signal?: AbortSignal,
  ) {
    const snapshot = await this.deletionSnapshot(
      folder,
      uid,
      uidValidity,
      permanent,
      signal,
    );
    return this.saveReview(
      this.approvals.request(
        permanent ? "delete" : "trash",
        `${folder}:${uidValidity}:${uid}`,
        0,
        snapshot,
      ),
    );
  }
  async deleteEmail(
    folder: string,
    uid: number,
    uidValidity: string,
    permanent: boolean,
    token: string | undefined,
    signal?: AbortSignal,
  ) {
    this.checkDeletion(permanent);
    assert(
      token !== undefined || this.grants.remove,
      "APPROVAL_REQUIRED",
      "A signed deletion token is required.",
    );
    const snapshot = await this.deletionSnapshot(
        folder,
        uid,
        uidValidity,
        permanent,
        signal,
      ),
      action = permanent ? "delete" : "trash",
      target = `${folder}:${uidValidity}:${uid}`;
    this.checkDeletion(permanent);
    const confirmation =
      token === undefined
        ? undefined
        : this.approvals.verify(token, action, target, 0, snapshot);
    this.storage.transaction(() => {
      if (confirmation) this.storage.consume(confirmation);
      this.storage.audit(`${action}_started`, target, {
        signed: Boolean(confirmation),
      });
    });
    try {
      const result = await this.gateway.call(
        action,
        {
          folder,
          uid,
          uid_validity: uidValidity,
          expected_hash: snapshot.raw_sha256,
          destination: snapshot.destination,
        },
        signal,
      );
      this.storage.audit(`${action}_completed`, target);
      return result;
    } catch {
      throw new AppError(
        "DELETE_UNCERTAIN",
        "Deletion or Trash move failed or has an uncertain outcome. Reload the mailbox before any retry. A consumed token cannot be reused.",
      );
    }
  }
  async testConnection(signal?: AbortSignal) {
    const check = async (operation: () => Promise<object>) => {
      try {
        return await operation();
      } catch (error) {
        return { connected: false, error: publicError(error) };
      }
    };
    const [imap, smtp] = await Promise.all([
      check(() => this.gateway.call("test", {}, signal)),
      check(() => this.sender.test(signal)),
    ]);
    return { imap, smtp, test_email_sent: false };
  }
}
