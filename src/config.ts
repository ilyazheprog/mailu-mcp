import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { assert } from "./errors.js";
import { selectedProfileName, selectedProfileValues } from "./profiles.js";
import { vaultPaths } from "./vault.js";

export interface Config {
  smtp: {
    host: string;
    port: number;
    username: string;
    password: string;
    security: "implicit_tls" | "starttls";
  };
  imap: {
    host: string;
    port: number;
    username: string;
    password: string;
    security: "implicit_tls";
  };
  from: { address: string; name: string };
  aliases: string[];
  databasePath: string;
  storageBackend: "sqlite" | "encrypted_file";
  statePath: string;
  stateKeyFile: string;
  mailboxScope: string;
  attachmentsDir: string;
  publicKey: string;
  logLevel: "debug" | "info" | "warn" | "error";
  maxAttachmentBytes: number;
  maxMessageBytes: number;
  maxRecipients: number;
  maxEmailsPerHour: number;
  maxScan: number;
  timeoutMs: number;
  confirmationSeconds: number;
  attachmentTypes: string[];
  folders: { sent?: string; drafts?: string; trash?: string };
  python: string;
  caFile?: string;
}
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const profileValues = selectedProfileValues(env);
  const defaults = vaultPaths(env);
  function get(key: string, fallback = ""): string {
    // A selected local profile is authoritative for account-specific values.
    // It lets the operator keep several Mailu connections without putting
    // passwords in .env or SQLite. General safety/runtime settings remain in
    // the environment.
    if (profileValues[key] !== undefined) return profileValues[key]!;
    assert(
      !(env[key] && env[`${key}_FILE`]),
      "CONFIG_ERROR",
      `${key}: use a value or a secret file, not both.`,
    );
    if (env[`${key}_FILE`]) {
      try {
        return readFileSync(env[`${key}_FILE`]!, "utf8").replace(/\r?\n$/, "");
      } catch {
        throw new Error(`Cannot read secret file for ${key}`);
      }
    }
    return env[key] ?? fallback;
  }
  function required(key: string): string {
    const value = get(key);
    assert(
      value.length > 0 && !/[\r\n\0]/.test(value),
      "CONFIG_ERROR",
      `${key} is required and must be a single line.`,
    );
    return value;
  }
  function integer(key: string, fallback: number, max = 1000000): number {
    const value = Number(get(key, String(fallback)));
    assert(
      Number.isSafeInteger(value) && value > 0 && value <= max,
      "CONFIG_ERROR",
      `${key} must be between 1 and ${max}.`,
    );
    return value;
  }
  const smtpSecurity = get("SMTP_SECURITY", "implicit_tls");
  assert(
    smtpSecurity === "implicit_tls" || smtpSecurity === "starttls",
    "CONFIG_ERROR",
    "SMTP_SECURITY must be implicit_tls or starttls.",
  );
  assert(
    get("IMAP_SECURITY", "implicit_tls") === "implicit_tls",
    "CONFIG_ERROR",
    "IMAP requires implicit TLS.",
  );
  const storageBackend = get("STORAGE_BACKEND", "encrypted_file");
  assert(
    storageBackend === "encrypted_file" || storageBackend === "sqlite",
    "CONFIG_ERROR",
    "STORAGE_BACKEND must be encrypted_file or sqlite.",
  );
  const mailboxScope = get(
    "MAILBOX_SCOPE",
    selectedProfileName(env) ?? "default",
  );
  assert(
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(mailboxScope),
    "CONFIG_ERROR",
    "MAILBOX_SCOPE has an invalid name.",
  );
  assert(
    env.NODE_TLS_REJECT_UNAUTHORIZED !== "0",
    "CONFIG_ERROR",
    "TLS certificate verification cannot be disabled.",
  );
  const username = required("SMTP_USERNAME");
  const address = required("MAIL_FROM_ADDRESS").toLowerCase();
  const aliases = get("ALLOWED_FROM_ADDRESSES")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  assert(
    address === username.toLowerCase() || aliases.includes(address),
    "CONFIG_ERROR",
    "MAIL_FROM_ADDRESS must match SMTP_USERNAME or an explicitly configured alias.",
  );
  const logLevel = get("LOG_LEVEL", "info");
  assert(
    ["debug", "info", "warn", "error"].includes(logLevel),
    "CONFIG_ERROR",
    "Invalid LOG_LEVEL.",
  );
  assert(
    !(env.APPROVAL_PUBLIC_KEY && env.APPROVAL_PUBLIC_KEY_FILE),
    "CONFIG_ERROR",
    "Configure one approval public key source.",
  );
  let publicKey = env.APPROVAL_PUBLIC_KEY ?? "";
  if (!publicKey) {
    const defaultPublicKey = resolve(
      env.APPROVAL_PUBLIC_KEY_FILE ?? "secrets/approval-public.pem",
    );
    try {
      publicKey = readFileSync(defaultPublicKey, "utf8");
    } catch (error) {
      assert(
        (error as NodeJS.ErrnoException).code === "ENOENT",
        "CONFIG_ERROR",
        "Cannot read approval public key file.",
      );
      // Reading and drafting do not require a signer. Sending/deletion fail closed.
    }
  }
  assert(
    !publicKey ||
      (publicKey.includes("BEGIN PUBLIC KEY") &&
        !publicKey.includes("PRIVATE KEY")),
    "CONFIG_ERROR",
    "Configure an Ed25519 APPROVAL_PUBLIC_KEY_FILE. The server must not receive the private key.",
  );
  publicKey = publicKey.trim();
  return {
    smtp: {
      host: required("SMTP_HOST"),
      port: integer("SMTP_PORT", 465, 65535),
      username,
      password: required("SMTP_PASSWORD"),
      security: smtpSecurity,
    },
    imap: {
      host: required("IMAP_HOST"),
      port: integer("IMAP_PORT", 993, 65535),
      username: required("IMAP_USERNAME"),
      password: required("IMAP_PASSWORD"),
      security: "implicit_tls",
    },
    from: { address, name: get("MAIL_FROM_NAME", "") },
    aliases,
    databasePath: resolve(get("DATABASE_PATH", "data/mailu.sqlite")),
    storageBackend: storageBackend as "sqlite" | "encrypted_file",
    statePath: resolve(get("STATE_FILE", defaults.file)),
    stateKeyFile: resolve(get("STATE_KEY_FILE", defaults.keyFile)),
    mailboxScope,
    attachmentsDir: resolve(get("ATTACHMENTS_DIR", "data/attachments")),
    publicKey,
    logLevel: logLevel as Config["logLevel"],
    maxAttachmentBytes: integer("MAX_ATTACHMENT_MB", 10, 100) * 1024 * 1024,
    maxMessageBytes: integer("MAX_MESSAGE_MB", 25, 200) * 1024 * 1024,
    maxRecipients: integer("MAX_RECIPIENTS_PER_EMAIL", 5, 100),
    maxEmailsPerHour: integer("MAX_EMAILS_PER_HOUR", 10, 10000),
    maxScan: integer("MAX_SCAN_MESSAGES", 10000),
    timeoutMs: integer("CONNECTION_TIMEOUT_SECONDS", 30, 300) * 1000,
    confirmationSeconds: integer("CONFIRMATION_TTL_SECONDS", 300, 900),
    attachmentTypes: get(
      "ALLOWED_ATTACHMENT_TYPES",
      "application/pdf,image/png,image/jpeg",
    )
      .split(",")
      .map((s) => s.trim()),
    folders: {
      sent: get("IMAP_SENT_FOLDER") || undefined,
      drafts: get("IMAP_DRAFTS_FOLDER") || undefined,
      trash: get("IMAP_TRASH_FOLDER") || undefined,
    },
    python: get("PYTHON_BIN", "python3"),
    caFile: get("TLS_CA_FILE") || undefined,
  };
}
