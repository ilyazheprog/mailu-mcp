import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { connect, type Socket } from "node:net";
import { readFileSync } from "node:fs";
import nodemailer from "nodemailer";
import type { Config } from "./config.js";
import type {
  Email,
  Mailbox,
  Query,
  SearchResult,
  DraftContent,
} from "./model.js";
import type { Attachments } from "./attachments.js";
import { AppError, assert } from "./errors.js";
import { sanitizeHTML, htmlText } from "./html.js";

export interface MailGateway {
  call<T>(operation: string, params?: object, signal?: AbortSignal): Promise<T>;
  search(query: Query, signal?: AbortSignal): Promise<SearchResult>;
  read(
    folder: string,
    uid: number,
    uidValidity?: string,
    signal?: AbortSignal,
  ): Promise<Email>;
  mailboxes(signal?: AbortSignal): Promise<Mailbox[]>;
}
export class PythonMailGateway implements MailGateway {
  constructor(private config: Config) {}
  async call<T>(
    operation: string,
    params: object = {},
    signal?: AbortSignal,
  ): Promise<T> {
    const readOnly = [
      "mailboxes",
      "special",
      "search",
      "index",
      "read",
      "download",
      "test",
      "parse",
    ].includes(operation);
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.once<T>(operation, params, signal);
      } catch (error) {
        if (
          !readOnly ||
          attempt >= 2 ||
          !(error instanceof AppError) ||
          error.code !== "IMAP_TRANSIENT" ||
          signal?.aborted
        )
          throw error;
        await delay(100 * 2 ** attempt + Math.random() * 50, undefined, {
          signal,
        });
      }
    }
  }
  private once<T>(
    operation: string,
    params: object,
    signal?: AbortSignal,
  ): Promise<T> {
    assert(!signal?.aborted, "CANCELLED", "Operation cancelled.");
    const child = spawn(
      this.config.python,
      [fileURLToPath(new URL("../../python/imap_worker.py", import.meta.url))],
      {
        stdio: ["pipe", "pipe", "ignore"],
        // No SMTP credentials, private approval key, or client environment go to this process.
        env: {
          PATH: process.env.PATH,
          LANG: "C.UTF-8",
          PYTHONDONTWRITEBYTECODE: "1",
        },
      },
    );
    const request = {
      operation,
      params,
      config: {
        ...this.config.imap,
        delete_mode: this.config.deleteMode,
        timeout: this.config.timeoutMs / 1000,
        max_message_bytes: this.config.maxMessageBytes,
        max_attachment_bytes: this.config.maxAttachmentBytes,
        max_scan: this.config.maxScan,
        folders: this.config.folders,
        ca_file: this.config.caFile,
      },
    };
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0,
        settled = false;
      const finish = (error?: unknown, value?: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        if (error) {
          child.kill("SIGKILL");
          reject(error);
        } else resolve(value!);
      };
      const cancel = () =>
        finish(new AppError("CANCELLED", "Operation cancelled."));
      const timer = setTimeout(
        () =>
          finish(
            new AppError("IMAP_TRANSIENT", "IMAP operation timed out.", true),
          ),
        this.config.timeoutMs,
      );
      signal?.addEventListener("abort", cancel, { once: true });
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > this.config.maxMessageBytes * 3 + 8 * 1024 * 1024) {
          finish(
            new AppError(
              "RESPONSE_TOO_LARGE",
              "Mail response exceeds the safety limit.",
            ),
          );
          return;
        }
        chunks.push(chunk);
      });
      child.on("error", () =>
        finish(
          new AppError(
            "HELPER_UNAVAILABLE",
            "Cannot start Python mail helper. Install Python 3.12 or newer.",
          ),
        ),
      );
      child.stdin.on("error", () =>
        finish(
          new AppError(
            "IMAP_TRANSIENT",
            "Mail helper input interrupted.",
            true,
          ),
        ),
      );
      child.on("close", (code) => {
        if (settled) return;
        try {
          assert(code === 0, "HELPER_ERROR", "Mail helper failed.");
          const response = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (!response.ok)
            throw new AppError(
              response.error.code,
              response.error.message,
              response.error.code === "IMAP_TRANSIENT",
            );
          finish(undefined, response.result as T);
        } catch (error) {
          finish(error);
        }
      });
      child.stdin.end(JSON.stringify(request));
      if (signal?.aborted) cancel();
    });
  }
  search(query: Query, signal?: AbortSignal) {
    return this.call<SearchResult>("search", query, signal);
  }
  async read(
    folder: string,
    uid: number,
    uidValidity?: string,
    signal?: AbortSignal,
  ) {
    const email = await this.call<Email>(
      "read",
      { folder, uid, uid_validity: uidValidity },
      signal,
    );
    email.html_body = sanitizeHTML(email.html_body ?? "");
    if (!email.text_body) email.text_body = htmlText(email.html_body);
    return email;
  }
  mailboxes(signal?: AbortSignal) {
    return this.call<Mailbox[]>("mailboxes", {}, signal);
  }
}
export async function buildRaw(
  config: Config,
  content: DraftContent,
  attachments: Attachments,
  messageID: string,
): Promise<Buffer> {
  assert(
    content.attachments.length <= config.maxAttachments,
    "INVALID_ATTACHMENTS",
    "Too many attachments.",
  );
  const files = await Promise.all(
    content.attachments.map((id) => attachments.read(id, true)),
  );
  const estimated =
    files.reduce((sum, item) => sum + Math.ceil(item.data.length * 1.4), 0) +
    Buffer.byteLength(content.text_body) * 3 +
    Buffer.byteLength(content.html_body) * 3 +
    65536;
  assert(
    estimated <= config.maxMessageBytes,
    "MESSAGE_TOO_LARGE",
    "Draft MIME message would exceed the configured size limit.",
  );
  const transport = nodemailer.createTransport({
    streamTransport: true,
    buffer: true,
    newline: "windows",
  });
  const info = await transport.sendMail({
    // SMTP envelope is supplied separately. StreamTransport otherwise retains a Bcc header.
    from: config.from,
    to: content.to,
    cc: content.cc,
    subject: content.subject,
    text: content.text_body,
    html: content.html_body || undefined,
    date: new Date(),
    messageId: messageID,
    inReplyTo: content.in_reply_to || undefined,
    references: content.references,
    attachments: files.map((file) => ({
      filename: file.metadata.filename,
      content: file.data,
      contentType: file.metadata.content_type,
      contentDisposition: "attachment",
    })),
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  const raw = Buffer.from(info.message as Buffer);
  assert(
    raw.length <= config.maxMessageBytes,
    "MESSAGE_TOO_LARGE",
    "MIME message exceeds the configured size limit.",
  );
  return raw;
}
export interface SMTPResult {
  accepted: string[];
  rejected: string[];
}
export interface Sender {
  send(
    raw: Buffer,
    recipients: string[],
    signal?: AbortSignal,
  ): Promise<SMTPResult>;
  test(signal?: AbortSignal): Promise<object>;
}
export function smtpOptions(config: Config) {
  return {
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.security === "implicit_tls",
    requireTLS: true,
    auth: { user: config.smtp.username, pass: config.smtp.password },
    tls: {
      rejectUnauthorized: true,
      minVersion: "TLSv1.2" as const,
      servername: config.smtp.host,
      ...(config.caFile ? { ca: readFileSync(config.caFile) } : {}),
    },
    connectionTimeout: config.timeoutMs,
    greetingTimeout: config.timeoutMs,
    socketTimeout: config.timeoutMs,
    logger: false as const,
    debug: false,
    pool: false as const,
    disableFileAccess: true,
    disableUrlAccess: true,
  };
}
export class SMTPSender implements Sender {
  constructor(private config: Config) {}
  private async run<T>(
    operation: (
      transport: ReturnType<typeof nodemailer.createTransport>,
    ) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    assert(!signal?.aborted, "CANCELLED", "SMTP operation cancelled.");
    let socket: Socket | undefined;
    const combined = AbortSignal.any([
      AbortSignal.timeout(this.config.timeoutMs),
      ...(signal ? [signal] : []),
    ]);
    const abort = () => socket?.destroy(new Error("Cancelled"));
    combined.addEventListener("abort", abort, { once: true });
    const transport = nodemailer.createTransport({
      ...smtpOptions(this.config),
      getSocket: (
        _options: unknown,
        callback: (
          error: Error | null,
          options?: { connection: Socket; secured: boolean },
        ) => void,
      ) => {
        let returned = false;
        socket = connect({
          host: this.config.smtp.host,
          port: this.config.smtp.port,
          signal: combined,
        });
        socket.once("error", (error) => {
          if (!returned) {
            returned = true;
            callback(error);
          }
        });
        socket.once("connect", () => {
          if (!returned) {
            returned = true;
            callback(null, { connection: socket!, secured: false });
          }
        });
      },
    });
    try {
      return await operation(
        transport as ReturnType<typeof nodemailer.createTransport>,
      );
    } finally {
      combined.removeEventListener("abort", abort);
      socket?.destroy();
      transport.close();
    }
  }
  async send(
    raw: Buffer,
    recipients: string[],
    signal?: AbortSignal,
  ): Promise<SMTPResult> {
    return this.run(async (transport) => {
      const info = await transport.sendMail({
        envelope: { from: this.config.from.address, to: recipients },
        raw,
        disableFileAccess: true,
        disableUrlAccess: true,
      });
      return {
        accepted: (info.accepted ?? []).map(String),
        rejected: (info.rejected ?? []).map(String),
      };
    }, signal);
  }
  async test(signal?: AbortSignal) {
    try {
      return await this.run(async (transport) => {
        await transport.verify();
        return {
          connected: true,
          tls: true,
          authenticated_account: this.config.smtp.username,
          security: this.config.smtp.security,
        };
      }, signal);
    } catch {
      throw new AppError(
        "SMTP_CONNECTION_FAILED",
        "SMTP authentication, TLS validation, or connection failed. No message was sent.",
      );
    }
  }
}
