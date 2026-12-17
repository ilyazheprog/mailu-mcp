import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { setup } from "./helpers.js";
import { loadConfig } from "../src/config.js";
import { MailService } from "../src/service.js";

const isolatedVault = {
  MAILU_VAULT_FILE: join(
    tmpdir(),
    `mailu-mcp-missing-${randomUUID()}`,
    "unused.vault",
  ),
  MAILU_VAULT_KEY_FILE: join(
    tmpdir(),
    `mailu-mcp-missing-${randomUUID()}`,
    "unused.key",
  ),
};

async function nodeChildPipesAvailable(): Promise<boolean> {
  // Some managed sandboxes block Node child stdio polling while allowing Python pipes.
  // Probe independently; a real server failure on an unrestricted host is still a failure.
  try {
    const probe = await promisify(execFile)(process.execPath, [
      "-e",
      "process.stdout.write('mailu-probe')",
    ]);
    return probe.stdout === "mailu-probe";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return false;
    throw error;
  }
}

test("official SDK stdio initialize, tool discovery and calls work with stdout containing only protocol", async (t) => {
  if (!(await nodeChildPipesAvailable())) {
    t.skip(
      "Sandbox blocks Node child stdio; rerun on an unrestricted Linux host.",
    );
    return;
  }
  const f = await setup();
  t.after(() => f.cleanup());
  const publicFile = join(f.directory, "public.pem");
  await writeFile(publicFile, f.config.publicKey);
  const env: Record<string, string> = {
    ...isolatedVault,
    PATH: process.env.PATH!,
    MAILU_DELETE_MODE: "full",
    SMTP_HOST: "localhost",
    IMAP_HOST: "localhost",
    SMTP_USERNAME: "alex@example.test",
    IMAP_USERNAME: "alex@example.test",
    SMTP_PASSWORD: "TEST_ONLY_SMTP",
    IMAP_PASSWORD: "TEST_ONLY_IMAP",
    MAIL_FROM_ADDRESS: "alex@example.test",
    APPROVAL_PUBLIC_KEY_FILE: publicFile,
    DATABASE_PATH: f.config.databasePath,
    STORAGE_BACKEND: "sqlite",
    ATTACHMENTS_DIR: f.config.attachmentsDir,
    LOG_LEVEL: "info",
  };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(process.cwd(), "dist/src/main.js")],
    env,
    stderr: "pipe",
  });
  const client = new Client({ name: "fixture-client", version: "1.0.0" });
  let stderr = "";
  await client.connect(transport);
  transport.stderr?.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  t.after(() => client.close());
  const catalog = await client.listTools();
  assert.equal(catalog.tools.length, 30);
  assert.ok(catalog.tools.some((tool) => tool.name === "send_draft"));
  assert.ok(!catalog.tools.some((tool) => /^approve/.test(tool.name)));
  const result = await client.callTool({
    name: "list_blocklist",
    arguments: {},
  });
  assert.deepEqual(
    JSON.parse((result.content as { text: string }[])[0]!.text),
    [],
  );
  const profiles = await client.callTool({
    name: "list_mailbox_profiles",
    arguments: {},
  });
  assert.deepEqual(
    JSON.parse((profiles.content as { text: string }[])[0]!.text),
    { active_profile: null, profiles: [] },
  );
  const failure = await client.callTool({
    name: "get_draft",
    arguments: { draft_id: "00000000-0000-4000-8000-000000000000" },
  });
  assert.equal(failure.isError, true);
  assert.ok(!JSON.stringify(failure).includes("TEST_ONLY_SMTP"));
  assert.ok(!stderr.includes("TEST_ONLY_SMTP"));
});
test("stdio setup mode starts without mailbox credentials, directories or a reviewer key", async (t) => {
  if (!(await nodeChildPipesAvailable())) {
    t.skip(
      "Sandbox blocks Node child stdio; rerun on an unrestricted Linux host.",
    );
    return;
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(process.cwd(), "dist/src/main.js")],
    env: { PATH: process.env.PATH!, ...isolatedVault },
    stderr: "pipe",
  });
  const client = new Client({ name: "setup-client", version: "1" });
  await client.connect(transport);
  t.after(() => client.close());
  const catalog = await client.listTools();
  assert.equal(catalog.tools.length, 6);
  assert.ok(
    catalog.tools.some((tool) => tool.name === "discover_mail_servers"),
  );
  const profiles = await client.callTool({
    name: "list_mailbox_profiles",
    arguments: {},
  });
  assert.deepEqual(
    JSON.parse((profiles.content as { text: string }[])[0]!.text),
    { active_profile: null, profiles: [] },
  );
});
test("setup rejects unexpected fields and exposes no bundled resources", async (t) => {
  const { server, drain } = createServer();
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "setup", version: "1" });
  await server.connect(b);
  await client.connect(a);
  t.after(async () => {
    await drain();
    await client.close();
    await server.close();
  });
  assert.equal(client.getServerCapabilities()?.resources, undefined);
  const result = await client.callTool({
    name: "discover_mail_servers",
    arguments: { email_address_or_domain: "example.test", unexpected: true },
  });
  assert.equal(result.isError, true);
});
test("MCP tools can create and preview but cannot silently approve a message", async (t) => {
  const f = await setup();
  t.after(() => f.cleanup());
  const { server, drain } = createServer(f.service);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "fixture", version: "1" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => {
    await drain();
    await client.close();
    await server.close();
  });
  const created = await client.callTool({
    name: "create_draft",
    arguments: {
      to: ["test@example.test"],
      subject: "Offer",
      text_body: "Hello",
    },
  });
  const id = JSON.parse(
    (created.content as { text: string }[])[0]!.text,
  ).draft_id;
  const preview = await client.callTool({
    name: "request_send_confirmation",
    arguments: { draft_id: id },
  });
  assert.match(
    (preview.content as { text: string }[])[0]!.text,
    /human reviewer/,
  );
  const rejected = await client.callTool({
    name: "send_draft",
    arguments: { draft_id: id, confirmation_token: "invented.token" },
  });
  assert.equal(rejected.isError, true);
  assert.equal(f.sender.calls, 0);
});
test("reviewer CLI refuses piped approvals", async (t) => {
  if (!(await nodeChildPipesAvailable())) {
    t.skip(
      "Sandbox blocks Node child stdio; reviewer CLI was also checked directly.",
    );
    return;
  }
  const f = await setup();
  t.after(() => f.cleanup());
  const run = promisify(execFile);
  await assert.rejects(
    run(process.execPath, [
      "dist/src/reviewer.js",
      "approve",
      "not-read.json",
      "not-read.pem",
    ]),
    (error) => {
      assert.match(
        (error as { stderr: string }).stderr,
        /HUMAN_REVIEW_REQUIRED/,
      );
      return true;
    },
  );
});
test("missing human approval key permits reads and drafting but never SMTP or deletion", async (t) => {
  const f = await setup();
  t.after(() => f.cleanup());
  const loaded = loadConfig({
    ...isolatedVault,
    SMTP_HOST: "localhost",
    IMAP_HOST: "localhost",
    SMTP_USERNAME: "alex@example.test",
    IMAP_USERNAME: "alex@example.test",
    SMTP_PASSWORD: "FIXTURE_SMTP",
    IMAP_PASSWORD: "FIXTURE_IMAP",
    MAIL_FROM_ADDRESS: "alex@example.test",
    APPROVAL_PUBLIC_KEY_FILE: join(f.directory, "missing-public-key.pem"),
  });
  assert.equal(loaded.publicKey, "");
  assert.equal(loaded.from.name, "");
  const service = new MailService(
    { ...f.config, publicKey: "" },
    f.storage,
    f.gateway,
    f.sender,
  );
  await service.attachments.initialize();
  const result = await service.createDraft({
    to: ["test@example.test"],
    subject: "Fixture",
    text_body: "Review me",
  });
  const review = await service.requestSend(result.draft_id);
  assert.ok(review.review);
  await assert.rejects(service.sendDraft(result.draft_id, "invented.token"), {
    code: "APPROVAL_NOT_CONFIGURED",
  });
  assert.throws(
    () => service.approvals.verify("invented.token", "delete", "target", 1, {}),
    { code: "APPROVAL_NOT_CONFIGURED" },
  );
  assert.equal(f.sender.calls, 0);
});
test("configuration rejects insecure protocols and conflicting secret sources", () => {
  assert.throws(
    () => loadConfig({ ...isolatedVault, SMTP_SECURITY: "plain" }),
    {
      code: "CONFIG_ERROR",
    },
  );
  assert.throws(
    () => loadConfig({ ...isolatedVault, IMAP_SECURITY: "starttls" }),
    {
      code: "CONFIG_ERROR",
    },
  );
  assert.throws(
    () => loadConfig({ ...isolatedVault, NODE_TLS_REJECT_UNAUTHORIZED: "0" }),
    {
      code: "CONFIG_ERROR",
    },
  );
  assert.throws(
    () =>
      loadConfig({
        ...isolatedVault,
        SMTP_SECURITY: "implicit_tls",
        SMTP_SECURITY_FILE: "/not-read",
      }),
    { code: "CONFIG_ERROR" },
  );
});
