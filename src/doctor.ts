import { publicError } from "./errors.js";
import type { MailGateway, Sender } from "./mail.js";

// Keep the CLI report independent of local state, message data and server banners.
export async function diagnose(gateway: MailGateway, sender: Sender) {
  async function probe(operation: () => Promise<object>) {
    try {
      const result = await operation();
      if (
        "connected" in result &&
        result.connected === true &&
        "tls" in result &&
        result.tls === true
      )
        return { ok: true, tls: true };
      return { ok: false, code: "UNVERIFIED_CONNECTION" };
    } catch (error) {
      return { ok: false, code: publicError(error).code };
    }
  }
  const [imap, smtp] = await Promise.all([
    probe(() => gateway.call("test")),
    probe(() => sender.test()),
  ]);
  return { ok: imap.ok && smtp.ok, imap, smtp, test_email_sent: false };
}
