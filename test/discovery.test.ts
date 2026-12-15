import test from "node:test";
import assert from "node:assert/strict";
import type { SrvRecord, MxRecord } from "node:dns";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  discoverMailServers,
  mailDomain,
  resolveMailServerOptions,
  type DiscoveryDNS,
} from "../src/discovery.js";
import { createServer } from "../src/server.js";
import { selectedProfileValues } from "../src/profiles.js";

function fixtureDNS(
  srv: Record<string, SrvRecord[]> = {},
  mx: MxRecord[] = [],
): DiscoveryDNS {
  return {
    async resolveSrv(name) {
      return srv[name] ?? [];
    },
    async resolveMx() {
      return mx;
    },
  };
}
const record = (name: string, port: number, priority = 0): SrvRecord => ({
  name,
  port,
  priority,
  weight: 1,
});
const dns = fixtureDNS(
  {
    "_imaps._tcp.example.test": [record("imap.provider.test.", 993)],
    "_submission._tcp.example.test": [record("smtp.provider.test.", 587)],
  },
  [{ exchange: "mx.provider.test.", priority: 10 }],
);

test("DNS SRV discovers third-party IMAP and STARTTLS submission, not the MX", async () => {
  const found = await discoverMailServers("hello@example.test", undefined, dns);
  assert.equal(found.domain, "example.test");
  assert.equal(found.imap?.host, "imap.provider.test");
  assert.equal(found.imap?.security, "implicit_tls");
  assert.equal(found.smtp?.host, "smtp.provider.test");
  assert.equal(found.smtp?.port, 587);
  assert.equal(found.smtp?.security, "starttls");
  assert.equal(found.authentication_tested, false);
  assert.equal(found.tls_tested, false);
  assert.deepEqual(found.warnings, []);
  const settings = await resolveMailServerOptions(
    { email_address: "hello@example.test" },
    undefined,
    dns,
  );
  assert.equal(settings.smtp_security, "starttls");
  assert.equal(settings.smtp_port, 587);
  assert.equal(settings.imap_port, 993);
});

test("implicit TLS submission is preferred, honors SRV priority, and preserves nonstandard ports", async () => {
  const found = await discoverMailServers(
    "example.test",
    undefined,
    fixtureDNS({
      "_imaps._tcp.example.test": [record("imap.provider.test", 1993)],
      "_submissions._tcp.example.test": [
        record("backup.provider.test", 1465, 20),
        record("smtp.provider.test", 2465, 10),
      ],
      "_submission._tcp.example.test": [record("starttls.provider.test", 587)],
    }),
  );
  assert.equal(found.imap?.port, 1993);
  assert.equal(found.smtp?.host, "smtp.provider.test");
  assert.equal(found.smtp?.port, 2465);
  assert.equal(found.smtp?.security, "implicit_tls");
  assert.equal(found.alternatives.smtp.length, 2);
});

test("MX and conventional names remain unverified and are never automatically selected", async () => {
  const dns = fixtureDNS({}, [{ exchange: "mx.provider.test", priority: 10 }]);
  const found = await discoverMailServers("example.test", undefined, dns);
  assert.equal(found.imap, null);
  assert.equal(found.smtp, null);
  assert.equal(found.candidates.smtp[0]?.source, "hostname_guess");
  assert.ok(
    found.candidates.smtp.some(
      (candidate) => candidate.source === "mx_candidate",
    ),
  );
  await assert.rejects(
    resolveMailServerOptions(
      { email_address: "hello@example.test" },
      undefined,
      dns,
    ),
    { code: "SERVER_DISCOVERY_INCOMPLETE" },
  );
});

test("explicit hosts override DNS and STARTTLS defaults to 587 without a lookup", async () => {
  const noDNS: DiscoveryDNS = {
    resolveSrv: async () => {
      throw new Error("DNS must not run");
    },
    resolveMx: async () => {
      throw new Error("DNS must not run");
    },
  };
  const endpoints = await resolveMailServerOptions(
    {
      smtp_host: "mail.internal.test",
      imap_host: "mail.internal.test",
      smtp_security: "starttls",
    },
    undefined,
    noDNS,
  );
  assert.equal(endpoints.smtp_host, "mail.internal.test");
  assert.equal(endpoints.smtp_port, 587);
  assert.equal(endpoints.imap_port, 993);
  assert.equal(endpoints.discovery, null);
});

test("disabled service and Null MX do not generate hostname guesses", async () => {
  const found = await discoverMailServers(
    "example.test",
    undefined,
    fixtureDNS(
      {
        "_imaps._tcp.example.test": [record(".", 0)],
        "_submissions._tcp.example.test": [record(".", 0)],
      },
      [{ exchange: ".", priority: 0 }],
    ),
  );
  assert.equal(found.imap, null);
  assert.equal(found.smtp, null);
  assert.deepEqual(found.candidates, { imap: [], smtp: [] });
  assert.ok(found.warnings.some((warning) => warning.includes("Null MX")));
});

test("discovery validates input, handles IDN, rejects invalid DNS records and respects cancellation", async () => {
  assert.equal(mailDomain("user@ПРИМЕР.РФ"), "xn--e1afmkfd.xn--p1ai");
  for (const value of [
    "https://example.test",
    "a@b@example.test",
    "example.test:465",
    "example.test\n",
    "127.0.0.1",
    "-bad.example",
    "@example.test",
  ])
    assert.throws(() => mailDomain(value), { code: "INVALID_DOMAIN" });
  const found = await discoverMailServers(
    "example.test",
    undefined,
    fixtureDNS({
      "_imaps._tcp.example.test": [record("imap.provider.test\n", 993)],
      "_submission._tcp.example.test": [record("smtp.provider.test", -1)],
    }),
  );
  assert.equal(found.imap, null);
  assert.equal(found.smtp, null);
  const signal = AbortSignal.abort();
  await assert.rejects(discoverMailServers("example.test", signal, dns), {
    name: "AbortError",
  });
  const failingDNS: DiscoveryDNS = {
    async resolveSrv() {
      throw Object.assign(new Error("DNS failed"), { code: "EREFUSED" });
    },
    async resolveMx() {
      throw Object.assign(new Error("DNS failed"), { code: "EREFUSED" });
    },
  };
  const failed = await discoverMailServers(
    "example.test",
    undefined,
    failingDNS,
  );
  assert.ok(
    failed.warnings.some((warning) => warning.includes("DNS lookup failed")),
  );
});

test("clean-install MCP discovers and provisions encrypted profiles without an account or approval key", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "mailu-setup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = {
    MAILU_VAULT_FILE: join(root, "new-data", "mailu.vault"),
    MAILU_VAULT_KEY_FILE: join(root, "new-secrets", "vault.key"),
    MAILBOX_SECRET_DIR: join(root, "operator"),
    MAILBOX_PROFILE: "",
  };
  const previous = Object.fromEntries(
    Object.keys(env).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  await mkdir(env.MAILBOX_SECRET_DIR, { mode: 0o700 });
  await writeFile(
    join(env.MAILBOX_SECRET_DIR, "password"),
    "FIXTURE_PASSWORD_ONLY",
    { mode: 0o600 },
  );
  const { server, drain } = createServer(undefined, dns);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "setup-fixture", version: "1" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => {
    await drain();
    await client.close();
    await server.close();
  });
  const catalog = await client.listTools();
  assert.equal(catalog.tools.length, 6);
  assert.ok(
    catalog.tools.some((tool) => tool.name === "discover_mail_servers"),
  );
  assert.ok(!catalog.tools.some((tool) => tool.name === "send_draft"));
  const found = await client.callTool({
    name: "discover_mail_servers",
    arguments: { email_address_or_domain: "hello@example.test" },
  });
  assert.equal(found.isError, undefined);
  assert.match(JSON.stringify(found), /smtp.provider.test/);
  const added = await client.callTool({
    name: "add_mailbox_profile",
    arguments: {
      profile_name: "fixture",
      email_address: "hello@example.test",
      smtp_password_file: "password",
      imap_password_file: "password",
    },
  });
  assert.equal(added.isError, undefined);
  assert.ok(!JSON.stringify(added).includes("FIXTURE_PASSWORD_ONLY"));
  const values = selectedProfileValues(env);
  assert.equal(values.SMTP_HOST, "smtp.provider.test");
  assert.equal(values.SMTP_PORT, "587");
  assert.equal(values.SMTP_SECURITY, "starttls");
  assert.equal(values.IMAP_USERNAME, "hello@example.test");
  const ciphertext = await readFile(env.MAILU_VAULT_FILE);
  assert.ok(!ciphertext.includes("FIXTURE_PASSWORD_ONLY"));
});
