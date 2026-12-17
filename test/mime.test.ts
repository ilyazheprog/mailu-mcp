import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.js";
import { PythonMailGateway, buildRaw, smtpOptions } from "../src/mail.js";
import { normalizeDraft } from "../src/service.js";
import { sanitizeHTML, htmlText } from "../src/html.js";
import { threadFor } from "../src/threads.js";
import { email } from "./helpers.js";

test("Nodemailer MIME roundtrip through the real Python MIME helper preserves Russian and Unicode attachments", async (t) => {
  const f = await setup();
  t.after(() => f.cleanup());
  const attachment = await f.service.attachments.register(
    Buffer.from("%PDF-1.7\nfixture"),
    "медиа-кит.pdf",
    "application/pdf",
  );
  const content = normalizeDraft(
    {
      to: ["test@example.test"],
      subject: "Реклама 🎃",
      text_body: "Здравствуйте, команда!\nЦена — 3 000 ₽",
      html_body: "<p>Здравствуйте, команда!</p>",
      attachments: [attachment.id],
      in_reply_to: "<root@example.test>",
      references: ["<root@example.test>"],
    },
    f.config,
  );
  const raw = await buildRaw(
    f.config,
    content,
    f.service.attachments,
    "<roundtrip@example.test>",
  );
  const gateway = new PythonMailGateway(f.config);
  const parsed = await gateway.call<{
    subject: string;
    text_body: string;
    html_body: string;
    attachments: { filename: string; size: number }[];
    in_reply_to: string;
  }>("parse", { raw: raw.toString("base64") });
  assert.equal(parsed.subject, content.subject);
  assert.match(parsed.text_body, /3 000 ₽/);
  assert.match(parsed.html_body, /Здравствуйте/);
  assert.equal(parsed.attachments[0]!.filename, "медиа-кит.pdf");
  assert.equal(parsed.attachments[0]!.size, 16);
  assert.equal(parsed.in_reply_to, "<root@example.test>");
});
test("HTML-only messages become safe plaintext and remote content is removed", () => {
  const unsafe =
    '<p onclick="alert(1)">Привет<img src="https://tracker.test/pixel"><script>steal()</script><a href="javascript:evil()">мир</a></p><svg onload="evil()"></svg><style>body{background:url(https://x)}</style>';
  const safe = sanitizeHTML(unsafe);
  assert.ok(!/onclick|img|src=|href=|script|svg|style|https|steal/.test(safe));
  assert.equal(htmlText(safe), "Приветмир");
});
test("TLS verification and mandatory STARTTLS cannot be downgraded", async (t) => {
  const f = await setup();
  t.after(() => f.cleanup());
  let options = smtpOptions(f.config);
  assert.equal(options.secure, true);
  assert.equal(options.tls.rejectUnauthorized, true);
  f.config.smtp.security = "starttls";
  options = smtpOptions(f.config);
  assert.equal(options.secure, false);
  assert.equal(options.requireTLS, true);
  assert.equal(options.tls.minVersion, "TLSv1.2");
});
test("thread graph crosses incoming/sent folders and deduplicates copies chronologically", () => {
  const root = email({
    folder: "Sent",
    uid: 2,
    from: ["alex@example.test"],
    to: ["test@example.test"],
    message_id: "<root@example.test>",
    date: "2026-10-01",
  });
  const reply = email({
    message_id: "<reply@example.test>",
    in_reply_to: root.message_id,
    references: [root.message_id],
    date: "2026-10-02",
  });
  const followup = email({
    folder: "Sent",
    uid: 3,
    from: ["alex@example.test"],
    to: ["test@example.test"],
    message_id: "<followup@example.test>",
    in_reply_to: reply.message_id,
    references: [root.message_id, reply.message_id],
    date: "2026-10-03",
  });
  const copy = { ...reply, folder: "Archive", uid: 10 };
  const thread = threadFor([followup, copy, root, reply], reply);
  assert.deepEqual(
    thread.messages.map((message) => message.message_id),
    [root.message_id, reply.message_id, followup.message_id],
  );
  assert.equal(thread.messages[1]!.locations!.length, 2);
  assert.equal(thread.inferred, false);
});
test("missing thread headers use a labeled conservative fallback", () => {
  const a = email({ message_id: "", subject: "Advertising" }),
    b = email({
      uid: 2,
      message_id: "",
      subject: "Re: Advertising",
      date: "2026-10-02",
    });
  const unrelated = email({
    uid: 3,
    message_id: "",
    subject: "Re: Advertising",
    from: ["unrelated@example.test"],
  });
  const thread = threadFor([a, b, unrelated], a);
  assert.equal(thread.messages.length, 2);
  assert.equal(thread.inferred, true);
});

test("outbound links survive editing and MIME, while received content loses attributes", async (t) => {
  const f = await setup();
  t.after(() => f.cleanup());
  const html =
    '<p><a href="https://t.me/example_channel?direct" ping="https://example.test/" onclick="x()">Написать</a> <a href="https://example.test/a?x=1&amp;y=2#part" target="_blank">Диплом</a></p>';
  const draft = normalizeDraft(
    { to: ["reader@example.test"], html_body: html },
    f.config,
  );
  assert.equal(
    draft.html_body,
    '<p><a href="https://t.me/example_channel?direct">Написать</a> <a href="https://example.test/a?x=1&amp;y=2#part">Диплом</a></p>',
  );
  assert.equal(
    draft.text_body,
    "Написать (https://t.me/example_channel?direct) Диплом (https://example.test/a?x=1&y=2#part)",
  );
  assert.equal(normalizeDraft(draft, f.config).html_body, draft.html_body);
  assert.equal(
    sanitizeHTML(draft.html_body),
    "<p><a>Написать</a> <a>Диплом</a></p>",
  );
  const raw = await buildRaw(
    f.config,
    draft,
    f.service.attachments,
    "<links@example.test>",
  );
  const parsed = await new PythonMailGateway(f.config).call<{
    html_body: string;
  }>("parse", { raw: raw.toString("base64") });
  assert.equal(parsed.html_body.trim(), draft.html_body);
});
test("draft anchors reject dangerous, relative, credentialed and malformed links", async (t) => {
  const f = await setup();
  t.after(() => f.cleanup());
  for (const href of [
    "javascript:evil()",
    "java&#x09;script:x",
    "data:text/html,test",
    "file:///tmp/x",
    "//example.test",
    "https://user@example.test",
    "https://",
    "https://bad host",
    "https://example.test&#10;/a",
  ]) {
    const d = normalizeDraft(
      { to: ["reader@example.test"], html_body: `<a href="${href}">text</a>` },
      f.config,
    );
    assert.equal(d.html_body, "text");
  }
  const d = normalizeDraft(
    {
      to: ["reader@example.test"],
      text_body: "explicit",
      html_body:
        '<a href="https://example.test/?q=&quot;onload=&quot;x" style="color:red">text</a>',
    },
    f.config,
  );
  assert.equal(d.text_body, "explicit");
  assert.equal(
    d.html_body,
    '<a href="https://example.test/?q=%22onload=%22x">text</a>',
  );
});
