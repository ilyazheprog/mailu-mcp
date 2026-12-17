import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { setup } from "./helpers.js";

async function configuredTools() {
  const fixture = await setup();
  const { server, drain } = createServer(fixture.service);
  const client = new Client({ name: "manifest", version: "1" });
  try {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    const { tools, nextCursor } = await client.listTools();
    assert(!nextCursor, "Refusing to export a partial tool list");
    assert(tools.some(({ name }) => name === "list_mailboxes"));
    return tools.map(({ name, description }) => {
      assert(description?.trim(), name);
      return { name, description };
    });
  } finally {
    await drain();
    await client.close();
    await server.close();
    await fixture.cleanup();
  }
}

const path = "manifest.json";
const manifest = JSON.parse(await readFile(path, "utf8"));
const tools = await configuredTools();
if (process.argv[2] === "--write") {
  await writeFile(path, JSON.stringify({ ...manifest, tools }, null, 2) + "\n");
} else {
  assert.deepEqual(
    manifest.tools,
    tools,
    "Stale manifest. Run npm run manifest",
  );
}
