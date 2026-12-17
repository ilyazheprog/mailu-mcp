#!/usr/bin/env node
import { diagnose } from "./doctor.js";
import { version } from "./version.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import type { StorageLike } from "./storage.js";
import { FileStorage } from "./file-storage.js";
import { EncryptedVault, vaultPaths } from "./vault.js";
import { PythonMailGateway, SMTPSender } from "./mail.js";
import { MailService } from "./service.js";
import { createServer } from "./server.js";
import { publicError } from "./errors.js";
import {
  assertProfileName,
  listVaultProfiles,
  profileMetadata,
  removeVaultProfile,
  selectedProfileName,
  updateVaultProfilePasswords,
  writeVaultProfile,
  type MailboxProfile,
} from "./profiles.js";
import { createInterface } from "node:readline/promises";

async function ask(question: string, fallback = ""): Promise<string> {
  const readline = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const answer = (
      await readline.question(
        `${question}${fallback ? ` [${fallback}]` : ""}: `,
      )
    ).trim();
    return answer || fallback;
  } finally {
    readline.close();
  }
}

async function askSecret(question: string): Promise<string> {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error(
      "Mailbox password entry requires a local operator terminal.",
    );
  process.stdout.write(`${question}: `);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (error?: Error) => {
      process.stdin.off("data", onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const character of chunk) {
        if (character === "\u0003")
          return finish(new Error("Password entry cancelled."));
        if (character === "\r" || character === "\n") return finish();
        if (character === "\u007f" || character === "\b") {
          value = value.slice(0, -1);
        } else if (character >= " ") {
          value += character;
        }
      }
    };
    process.stdin.on("data", onData);
  });
}

function port(value: string, field: string): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 1 || result > 65535)
    throw new Error(`${field} must be a port between 1 and 65535.`);
  return result;
}

async function mailboxCommand(args: string[]) {
  const [command, name] = args;
  if (command === "list") {
    const profiles = listVaultProfiles();
    process.stdout.write(
      JSON.stringify(profiles.map(profileMetadata), null, 2) + "\n",
    );
    return;
  }
  if (command === "remove") {
    if (!name || !process.stdin.isTTY || !process.stdout.isTTY)
      throw new Error(
        "Mailbox removal requires a local operator terminal and a profile name.",
      );
    assertProfileName(name);
    const confirmation = await ask(
      `Type DELETE MAILBOX PROFILE ${name} to remove the local connection profile`,
    );
    if (confirmation !== `DELETE MAILBOX PROFILE ${name}`)
      throw new Error("Mailbox profile was not removed.");
    removeVaultProfile(process.env, name);
    process.stdout.write(JSON.stringify({ removed: name }) + "\n");
    return;
  }
  if (command === "password") {
    if (!name || !process.stdin.isTTY || !process.stdout.isTTY)
      throw new Error(
        "Mailbox password changes require a local operator terminal and a profile name.",
      );
    assertProfileName(name);
    const smtpPassword = await askSecret("SMTP password");
    const imapPassword = await askSecret("IMAP password");
    updateVaultProfilePasswords(process.env, name, smtpPassword, imapPassword);
    process.stdout.write(JSON.stringify({ updated_passwords: name }) + "\n");
    return;
  }
  if (command === "add") {
    if (!name || !process.stdin.isTTY || !process.stdout.isTTY)
      throw new Error(
        "Mailbox addition requires a local operator terminal and a profile name.",
      );
    assertProfileName(name);
    const smtpHost = await ask("SMTP host");
    const smtpSecurity = await ask(
      "SMTP security (implicit_tls or starttls)",
      "implicit_tls",
    );
    if (smtpSecurity !== "implicit_tls" && smtpSecurity !== "starttls")
      throw new Error("SMTP security must be implicit_tls or starttls.");
    const smtpUsername = await ask("SMTP username");
    const smtpPort = port(
      await ask("SMTP port", smtpSecurity === "starttls" ? "587" : "465"),
      "SMTP_PORT",
    );
    const imapHost = await ask("IMAP host", smtpHost);
    const imapUsername = await ask("IMAP username", smtpUsername);
    const imapPort = port(await ask("IMAP port", "993"), "IMAP_PORT");
    const fromAddress = await ask("From address", smtpUsername).then((value) =>
      value.toLowerCase(),
    );
    const fromName = await ask("From name", "");
    const aliases = (await ask("Allowed aliases (comma separated)", ""))
      .split(",")
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean);
    const caFile = await ask("Trusted CA bundle path (optional)", "");
    const smtpPassword = await askSecret("SMTP password");
    const imapPassword = await askSecret("IMAP password");
    const profile: MailboxProfile = {
      name,
      smtp_host: smtpHost,
      smtp_port: smtpPort,
      smtp_username: smtpUsername,
      smtp_security: smtpSecurity,
      imap_host: imapHost,
      imap_port: imapPort,
      imap_username: imapUsername,
      mail_from_address: fromAddress,
      mail_from_name: fromName,
      allowed_from_addresses: aliases,
      ...(caFile ? { ca_file: caFile } : {}),
    };
    writeVaultProfile(process.env, profile, smtpPassword, imapPassword);
    process.stdout.write(
      JSON.stringify({ added: name, encrypted_vault: vaultPaths().file }) +
        "\n",
    );
    return;
  }
  throw new Error(
    "Usage: mailbox add NAME | mailbox list | mailbox password NAME | mailbox remove NAME",
  );
}

async function main() {
  process.umask(0o077);
  if (process.argv[2] === "mailbox") {
    await mailboxCommand(process.argv.slice(3));
    return;
  }
  if (
    !process.argv[2] &&
    !selectedProfileName() &&
    !process.env.SMTP_USERNAME &&
    !process.env.SMTP_USERNAME_FILE &&
    !process.env.SMTP_HOST &&
    !process.env.IMAP_HOST
  ) {
    await serve();
    return;
  }
  const config = loadConfig();
  if (process.argv[2] === "doctor") {
    const report = await diagnose(
      new PythonMailGateway(config),
      new SMTPSender(config),
    );
    process.stdout.write(JSON.stringify(report) + "\n");
    if (!report.ok) process.exitCode = 1;
    return;
  }
  const storage: StorageLike =
    config.storageBackend === "encrypted_file"
      ? new FileStorage(
          openVault(config.statePath, config.stateKeyFile),
          config.mailboxScope,
        )
      : new (await import("./storage.js")).Storage(config.databasePath);
  const service = new MailService(
    config,
    storage,
    new PythonMailGateway(config),
    new SMTPSender(config),
  );
  await service.attachments.initialize();
  if (process.argv[2] === "import-attachment") {
    if (!process.argv[3] || !process.argv[4])
      throw new Error("Usage: import-attachment FILE MIME_TYPE");
    const attachment = await service.attachments.importFile(
      process.argv[3],
      process.argv[4],
    );
    process.stdout.write(JSON.stringify(attachment) + "\n");
    storage.close();
    return;
  }
  if (process.argv[2] === "unblock") {
    if (!process.stdin.isTTY || !process.argv[3])
      throw new Error("Unblock requires an operator terminal and an address.");
    storage.unblock(process.argv[3]);
    storage.close();
    return;
  }
  const readOnly = process.argv[2] === "--read-only";
  if (process.argv[2] && !readOnly) throw new Error("Unknown command");
  await serve(service, readOnly);
}

async function serve(service?: MailService, readOnly = false) {
  const { server, drain } = createServer(service, undefined, readOnly);
  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    await drain();
    await server.close();
    service?.storage.close();
  }
  process.once("SIGINT", () => {
    void stop();
  });
  process.once("SIGTERM", () => {
    void stop();
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const onclose = transport.onclose;
  transport.onclose = () => {
    onclose?.();
    void stop();
  };
  process.stdin.once("end", () => {
    void stop();
  });
  // Only fixed metadata is logged. Never serialize mail, errors from mail libraries, or configuration.
  if (["debug", "info"].includes(service?.config.logLevel ?? "info"))
    process.stderr.write(
      JSON.stringify({
        level: "info",
        event: "mcp_started",
        version,
        read_only: readOnly,
        mailbox_configured: Boolean(service),
      }) + "\n",
    );
}
function openVault(path: string, keyFile: string): EncryptedVault {
  try {
    return new EncryptedVault(path, keyFile);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as { code?: string }).code === "VAULT_NOT_INITIALIZED"
    )
      return EncryptedVault.initialize(path, keyFile);
    throw error;
  }
}
main().catch((error) => {
  process.stderr.write(
    JSON.stringify({
      level: "error",
      event: "startup_failed",
      error: publicError(error),
    }) + "\n",
  );
  process.exitCode = 1;
});
