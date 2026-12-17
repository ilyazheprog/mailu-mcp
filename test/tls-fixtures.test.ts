import { diagnose } from "../src/doctor.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createServer as tcpServer } from "node:net";
import { createServer as tlsServer, type TLSSocket } from "node:tls";
import type { Server } from "node:net";
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { setup } from "./helpers.js";
import { PythonMailGateway, SMTPSender } from "../src/mail.js";

async function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve((server.address() as { port: number }).port);
    });
  });
}
async function close(server: Server) {
  return new Promise<void>((resolve) => server.close(() => resolve()));
}

test("local TLS IMAP/SMTP fixtures validate authentication, trust, MIME, disconnects and SMTP failure without real recipients", async (t) => {
  const probe = tcpServer();
  try {
    await listen(probe);
    await close(probe);
  } catch (error) {
    if (
      ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")
    ) {
      t.skip(
        "Sandbox forbids loopback listening sockets. Run this required check on an unrestricted Linux host with OpenSSL.",
      );
      return;
    }
    throw error;
  }
  const f = await setup();
  t.after(() => f.cleanup());
  const keyPath = join(f.directory, "fixture-key.pem"),
    certPath = join(f.directory, "fixture-cert.pem");
  await promisify(execFile)("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-days",
    "1",
    "-subj",
    "/CN=localhost",
    "-addext",
    "subjectAltName=DNS:localhost,IP:127.0.0.1",
  ]);
  const tls = { key: await readFile(keyPath), cert: await readFile(certPath) };
  const sockets = new Set<TLSSocket>();
  let smtpMode: "accept" | "reject" | "drop" = "accept",
    submitted = 0;
  function track(socket: TLSSocket) {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
  }
  const smtp = tlsServer(tls, (socket) => {
    track(socket);
    socket.write("220 localhost fixture\r\n");
    let buffer = "",
      data = false;
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      while (buffer.includes("\r\n")) {
        const end = buffer.indexOf("\r\n"),
          line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data) {
          if (line !== ".") continue;
          data = false;
          submitted++;
          if (smtpMode === "drop") {
            socket.destroy();
            return;
          }
          socket.write(
            smtpMode === "reject"
              ? "550 fixture rejection\r\n"
              : "250 2.0.0 fixture accepted\r\n",
          );
        } else if (/^EHLO/.test(line))
          socket.write("250-localhost\r\n250 AUTH PLAIN\r\n");
        else if (/^AUTH PLAIN /.test(line))
          socket.write(
            Buffer.from(line.slice(11), "base64")
              .toString()
              .endsWith("\0FAKE_SMTP_PASSWORD")
              ? "235 authenticated\r\n"
              : "535 bad authentication\r\n",
          );
        else if (/^MAIL FROM:/.test(line)) socket.write("250 sender OK\r\n");
        else if (/^RCPT TO:/.test(line))
          socket.write(
            line.toLowerCase().includes("test@example.test")
              ? "250 recipient OK\r\n"
              : "550 fixture permits only test@example.test\r\n",
          );
        else if (line === "DATA") {
          data = true;
          socket.write("354 send data\r\n");
        } else if (line === "QUIT") {
          socket.end("221 bye\r\n");
        } else socket.write("250 OK\r\n");
      }
    });
  });
  const raw = Buffer.from(
    "From: test@example.test\r\nTo: alex@example.test\r\nSubject: Fixture\r\nMessage-ID: <fixture@example.test>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nПривет!",
  );
  let disconnectIMAP = false;
  const imap = tlsServer(tls, (socket) => {
    track(socket);
    socket.write("* OK fixture ready\r\n");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      while (buffer.includes("\r\n")) {
        const end = buffer.indexOf("\r\n"),
          line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const [tag, command, ...args] = line.split(" ");
        if (command === "CAPABILITY")
          socket.write(
            `* CAPABILITY IMAP4rev1 UIDPLUS MOVE\r\n${tag} OK capability\r\n`,
          );
        else if (command === "LOGIN")
          socket.write(
            args.join(" ").includes("FAKE_IMAP_PASSWORD")
              ? `${tag} OK authenticated\r\n`
              : `${tag} NO bad authentication\r\n`,
          );
        else if (command === "LIST")
          socket.write(
            `* LIST () "/" "INBOX"\r\n* LIST (\\Sent) "/" "Sent"\r\n${tag} OK list\r\n`,
          );
        else if (command === "STATUS")
          socket.write(
            `* STATUS "INBOX" (MESSAGES 1 UNSEEN 1)\r\n${tag} OK status\r\n`,
          );
        else if (command === "EXAMINE" || command === "SELECT")
          socket.write(
            `* 1 EXISTS\r\n* OK [UIDVALIDITY 42] validity\r\n${tag} OK selected\r\n`,
          );
        else if (command === "UID" && args[0] === "SEARCH")
          socket.write(`* SEARCH 1\r\n${tag} OK search\r\n`);
        else if (command === "UID" && args[0] === "FETCH") {
          if (disconnectIMAP) {
            socket.destroy();
            return;
          }
          socket.write(
            `* 1 FETCH (UID 1 FLAGS () RFC822.SIZE ${raw.length} BODY[] {${raw.length}}\r\n`,
          );
          socket.write(raw);
          socket.write(`)\r\n${tag} OK fetched\r\n`);
        } else if (command === "LOGOUT")
          socket.end(`* BYE\r\n${tag} OK logged out\r\n`);
        else socket.write(`${tag} BAD unsupported fixture operation\r\n`);
      }
    });
  });
  smtp.on("tlsClientError", () => {});
  imap.on("tlsClientError", () => {});
  const smtpPort = await listen(smtp),
    imapPort = await listen(imap);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all([close(smtp), close(imap)]);
  });
  f.config.smtp.host = "127.0.0.1";
  f.config.smtp.port = smtpPort;
  f.config.imap.host = "127.0.0.1";
  f.config.imap.port = imapPort;
  const untrustedSMTP = new SMTPSender(f.config),
    untrustedIMAP = new PythonMailGateway(f.config);
  await assert.rejects(untrustedSMTP.test());
  await assert.rejects(untrustedIMAP.call("test"), { code: "TLS_ERROR" });
  f.config.caFile = certPath;
  const sender = new SMTPSender(f.config),
    gateway = new PythonMailGateway(f.config);
  assert.equal((await diagnose(gateway, sender)).ok, true);
  assert.equal((await sender.test()).tls, true);
  const mailboxes = await gateway.mailboxes();
  assert.equal(mailboxes[0]!.total_messages, 1);
  const message = await gateway.read("INBOX", 1, "42");
  assert.match(message.text_body!, /Привет/);
  f.config.imap.password = "WRONG";
  await assert.rejects(gateway.call("test"), { code: "AUTH_FAILED" });
  f.config.imap.password = "FAKE_IMAP_PASSWORD";
  f.config.smtp.password = "WRONG";
  const report = await diagnose(gateway, sender);
  assert.equal(report.imap.ok, true);
  assert.equal(report.smtp.ok, false);
  await assert.rejects(sender.test());
  f.config.smtp.password = "FAKE_SMTP_PASSWORD";
  const response = await sender.send(
    Buffer.from(
      "From: alex@example.test\r\nTo: test@example.test\r\n\r\nFixture only\r\n",
    ),
    ["test@example.test"],
  );
  assert.deepEqual(response.accepted, ["test@example.test"]);
  smtpMode = "reject";
  await assert.rejects(
    sender.send(raw, ["test@example.test"]),
    (error) => Number((error as { responseCode: number }).responseCode) === 550,
  );
  smtpMode = "drop";
  await assert.rejects(sender.send(raw, ["test@example.test"]));
  assert.equal(submitted, 3);
  disconnectIMAP = true;
  await assert.rejects(gateway.read("INBOX", 1), { code: "IMAP_TRANSIENT" });
});
